import fs from 'node:fs'
import path from 'node:path'
import { checkAndCreateDirSync } from '@/utils'
import { createSaver, flushFile, readJSONFile, replaceFileSync, writeFileAtomic } from '@/utils/atomicFile'
import { syncLog } from '@/utils/log4js'
import { getUserConfig, type UserDataManage } from '@/user/data'

interface SnapshotInfo {
  latest: string | null
  time: number
  list: string[]
  clients: Record<string, { snapshotKey: string, lastSyncDate?: number }>
}

const isRecord = (data: unknown) => typeof data == 'object' && data !== null && !Array.isArray(data)
const isSnapshotInfo = (data: any) => isRecord(data) && Array.isArray(data.list) && isRecord(data.clients) &&
  // 有备份或者设备的记录，却没有最新的，当成空的会清空所有设备
  !!(data.latest || !(data.list.length || Object.keys(data.clients).length))

/**
 * 歌单、屏蔽规则的快照。
 * 设备记录的是它上次同步到的那一份，下次连接时，里面有而设备上没有的，就当作在设备上删掉了。
 * 所以快照丢了不能当成空的。
 * 快照文件都是同步读写的：换成异步的话，读写的这段时间里别的设备的修改会插进来
 */
export abstract class SnapshotDataManage<T> {
  userDataManage: UserDataManage
  snapshotDir: string
  snapshotInfoFilePath: string
  snapshotInfo: SnapshotInfo
  clientSnapshotKeys: string[]
  /** 磁盘上的索引用到的快照，服务重启后要从它们接着来 */
  private storedKeys: string[]
  /** 不确定断电后还在不在的快照文件 */
  private readonly unflushed = new Set<string>()
  private readonly saveSnapshotInfoThrottle: () => void

  /** 解析快照文件，内容不完整时抛出异常 */
  protected abstract decode(name: string, content: string): T

  isIncluedsDevice = (key: string) => {
    return this.clientSnapshotKeys.includes(key)
  }

  /** 中间不能有等待，不然刚确定要删的，可能又成了最新的或者某台设备的 */
  clearOldSnapshot = () => {
    const userMaxSnapshotNum = getUserConfig(this.userDataManage.userName).maxSnapshotNum
    if (userMaxSnapshotNum < 0) return
    const snapshotList = this.snapshotInfo.list.filter(key => !this.isIncluedsDevice(key)).slice(userMaxSnapshotNum)
    for (const name of snapshotList) {
      if (this.storedKeys.includes(name)) continue
      this.removeSnapshot(name)
      this.snapshotInfo.list.splice(this.snapshotInfo.list.indexOf(name), 1)
    }
  }

  updateDeviceSnapshotKey = async(clientId: string, key: string) => {
    // console.log('updateDeviceSnapshotKey', key)
    // 设备很晚才确认时，这份快照可能已经清理掉了，或者没来得及存进索引，留着它原来的记录
    if (key != this.snapshotInfo.latest && !this.snapshotInfo.list.includes(key)) return
    let client = this.snapshotInfo.clients[clientId]
    if (!client) client = this.snapshotInfo.clients[clientId] = { snapshotKey: '', lastSyncDate: 0 }
    if (client.snapshotKey) this.clientSnapshotKeys.splice(this.clientSnapshotKeys.indexOf(client.snapshotKey), 1)
    client.snapshotKey = key
    client.lastSyncDate = Date.now()
    this.clientSnapshotKeys.push(key)
    this.saveSnapshotInfoThrottle()
  }

  getDeviceCurrentSnapshotKey = async(clientId: string) => {
    // console.log('updateDeviceSnapshotKey', key)
    const client = this.snapshotInfo.clients[clientId]
    return client?.snapshotKey
  }

  getSnapshotInfo = async(): Promise<SnapshotInfo> => {
    return this.snapshotInfo
  }

  saveSnapshotInfo = (info: SnapshotInfo) => {
    this.snapshotInfo = info
    this.saveSnapshotInfoThrottle()
  }

  removeSnapshotInfo = (clientId: string) => {
    let client = this.snapshotInfo.clients[clientId]
    if (!client) return
    if (client.snapshotKey) this.clientSnapshotKeys.splice(this.clientSnapshotKeys.indexOf(client.snapshotKey), 1)
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.snapshotInfo.clients[clientId]
    this.saveSnapshotInfoThrottle()
  }

  private readonly getSnapshotPath = (name: string) => path.join(this.snapshotDir, `snapshot_${name}`)

  /** 文件不存在或者不完整时返回 null，其他错误照常抛出 */
  private readonly readSnapshot = (name: string): T | null => {
    const filePath = this.getSnapshotPath(name)
    let content: string
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      syncLog.warn(err)
      if ((err as NodeJS.ErrnoException).code != 'ENOENT') throw err
      return null
    }
    try {
      return this.decode(name, content)
    } catch (err) {
      syncLog.error('Damaged snapshot', filePath, err instanceof SyntaxError ? 'invalid JSON' : err)
      return null
    }
  }

  getSnapshot = async(name: string): Promise<T | null> => {
    return this.readSnapshot(name)
  }

  /**
   * 最新的快照读不出来时，退回到还能读的最近一份。
   * 丢掉的内容还在同步过它的设备上，把这些设备的记录也换成退回的这一份，它们下次连接时就会合并回来。
   * 一份都读不出来时返回 null，所有设备都按没有同步过处理
   */
  recoverSnapshot = async(): Promise<T | null> => {
    const info = this.snapshotInfo
    const keys = info.latest ? [info.latest, ...info.list] : []
    const lost = new Set<string>()
    let data: T | null = null
    for (const key of keys) {
      data = this.readSnapshot(key)
      if (data != null) break
      lost.add(key)
    }
    if (!lost.size) return data

    const [latest = null, ...list] = keys.filter(key => !lost.has(key))
    info.latest = latest
    info.list = list
    if (latest) {
      for (const client of Object.values(info.clients)) {
        if (lost.has(client.snapshotKey)) client.snapshotKey = latest
      }
    } else info.clients = {}
    this.clientSnapshotKeys = this.getClientSnapshotKeys()
    this.saveSnapshotInfo(info)
    syncLog.error('Snapshots lost', this.snapshotDir, [...lost], latest ? `using ${latest}` : 'nothing left, devices will be synced as new ones')
    return data
  }

  private readonly isSaved = (filePath: string, data: string) => {
    try {
      return fs.readFileSync(filePath, 'utf8') == data
    } catch {
      return false
    }
  }

  saveSnapshot = async(name: string, data: string) => {
    const filePath = this.getSnapshotPath(name)
    // 以前存过、还是完整的就不重写：新写的要等刷盘，这之前断电的话，原来好的那份也没了
    if (this.isSaved(filePath, data)) return
    syncLog.info('saveSnapshot', this.userDataManage.userName, name)
    try {
      replaceFileSync(filePath, data)
      this.unflushed.add(filePath)
    } catch (err) {
      syncLog.error(err)
      throw err
    }
  }

  removeSnapshot = (name: string) => {
    syncLog.info('removeSnapshot', this.userDataManage.userName, name)
    const filePath = this.getSnapshotPath(name)
    this.unflushed.delete(filePath)
    try {
      fs.unlinkSync(filePath)
    } catch (err) {
      syncLog.error(err)
    }
  }

  private readonly getClientSnapshotKeys = () => {
    return Object.values(this.snapshotInfo.clients).map(device => device.snapshotKey).filter(k => k)
  }

  /** 最新的和各台设备的，其余的只是备份 */
  private readonly getUsedKeys = () => {
    const { latest } = this.snapshotInfo
    return latest ? [latest, ...this.clientSnapshotKeys] : this.clientSnapshotKeys.slice()
  }

  /** 索引坏了或者没有时，按修改时间从快照文件重建。不知道各台设备同步到了哪一份，都按没有同步过处理 */
  private readonly rebuildSnapshotInfo = (): SnapshotInfo => {
    const files = fs.readdirSync(this.snapshotDir)
      .filter(name => /^snapshot_[\da-f]{32}$/.test(name))
      .map(name => ({ key: name.replace('snapshot_', ''), time: fs.statSync(path.join(this.snapshotDir, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time)
    const [latest = null, ...list] = files.map(file => file.key)
    return { latest, time: files[0]?.time ?? 0, list, clients: {} }
  }

  /** 索引用到的快照先刷盘，断电后才不会指向一个空文件。备份读不出来时会跳过，不用刷，连续修改很多次时才来得及存 */
  private readonly storeSnapshotInfo = async() => {
    this.clearOldSnapshot()
    const content = JSON.stringify(this.snapshotInfo)
    const keys = this.getUsedKeys()
    const files = keys.map(this.getSnapshotPath).filter(file => this.unflushed.delete(file))
    try {
      for (const file of files) await flushFile(file)
      await writeFileAtomic(this.snapshotInfoFilePath, content)
      this.storedKeys = keys
    } catch (err) {
      for (const file of files) this.unflushed.add(file)
      throw err
    }
  }

  constructor(userDataManage: UserDataManage, dirname: string, snapshotDirname: string, snapshotInfoFilename: string) {
    this.userDataManage = userDataManage

    const dir = path.join(userDataManage.userDir, dirname)
    checkAndCreateDirSync(dir)

    this.snapshotDir = path.join(dir, snapshotDirname)
    checkAndCreateDirSync(this.snapshotDir)

    this.snapshotInfoFilePath = path.join(dir, snapshotInfoFilename)
    this.saveSnapshotInfoThrottle = createSaver(this.snapshotInfoFilePath, this.storeSnapshotInfo)

    const snapshotInfo = readJSONFile<SnapshotInfo>(this.snapshotInfoFilePath, isSnapshotInfo)
    this.snapshotInfo = snapshotInfo ?? this.rebuildSnapshotInfo()
    // 没有快照的是新用户
    if (!snapshotInfo && this.snapshotInfo.latest) this.saveSnapshotInfo(this.snapshotInfo)

    this.clientSnapshotKeys = this.getClientSnapshotKeys()
    this.storedKeys = this.getUsedKeys()
    // 上次运行时不一定刷过，用到时再刷
    for (const key of [...this.storedKeys, ...this.snapshotInfo.list]) this.unflushed.add(this.getSnapshotPath(key))
  }
}
