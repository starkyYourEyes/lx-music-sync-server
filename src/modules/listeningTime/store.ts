import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeFileAtomic } from '@/utils/atomicFile'
import { syncLog } from '@/utils/log4js'

type Digest = LX.Sync.ListeningTime.Digest
type Song = LX.Sync.ListeningTime.Song
type Update = LX.Sync.ListeningTime.Update
type ServerState = LX.Sync.ListeningTime.ServerState

/** 一份计数。每一项都记着最后一次变化时的版本，客户端重连后只取它缺的部分 */
interface Device extends Digest {
  id: string
  name: string
  /**
   * 每次载入都换一个，旧的版本号随之作废：版本号先发给客户端，过几秒才存盘，
   * 异常退出后接着编号的话，同一个版本号就会先后代表两份不同的内容
   */
  epoch: string
  revision: number
  since?: number
  days: Map<string, { ms: number, revision: number }>
  songs: Map<string, Song & { revision: number }>
}

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const idRxp = new RegExp(`^${uuid}$`)
const fileRxp = new RegExp(`^${uuid}\\.json$`)
const dayRxp = /^\d{4}-\d{2}-\d{2}$/
const maxDevices = 200
const maxIdLength = 4096
const maxTextLength = 500
const saveDelay = 10 * 1000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value == 'object' && value != null && !Array.isArray(value)
const count = (value: unknown) => typeof value == 'number' && value > 0 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : 0
const isText = (value: unknown): value is string => typeof value == 'string' && value.length > 0 && value.length <= maxIdLength
const text = (value: unknown) => typeof value == 'string' ? value.substring(0, maxTextLength) : ''
const parseSong = (value: unknown): Song | null => {
  if (!isRecord(value) || !isText(value.source) || !isText(value.id)) return null
  return { source: value.source, id: value.id, name: text(value.name), singer: text(value.singer), ms: count(value.ms), plays: count(value.plays) }
}
const songKey = (song: Song) => `${song.source}:${song.id}`
const isAhead = (a: Digest, b: Digest) => a.ms > b.ms || a.plays > b.plays
const createDevice = (id: string): Device => ({ id, name: '', epoch: randomUUID(), revision: 0, ms: 0, plays: 0, days: new Map(), songs: new Map() })
const getRevision = (device: Device, revision = device.revision) => `${device.epoch}:${revision}`
/** 编号前四组相同的是客户端从同一份计数里分出来的，内容可能重叠，称为一组 */
const isSameGroup = (a: string, b: string) => a.slice(0, 24) == b.slice(0, 24)

const hashText = (text: string) => {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d)
  return (hash ^ (hash >>> 13)) >>> 0
}
/** 内容的校验值，和各项的顺序无关。客户端 listeningTime/sync.ts 里有同样的算法，要一起改 */
const getHash = (device: Device) => {
  let hash = hashText(`${device.ms}:${device.plays}`)
  const add = (text: string) => { hash = (hash + hashText(text)) % 0x100000000 }
  for (const [day, { ms }] of device.days) if (ms) add(`${day}:${ms}`)
  for (const [key, { ms, plays }] of device.songs) if (ms || plays) add(`${key}:${ms}:${plays}`)
  return hash
}

/** 合并进去，每一项只增不减，变化了的记上版本。没有变化时返回 false */
const merge = (device: Device, counts: Record<string, unknown>, revision: number) => {
  const digest = { ms: count(counts.ms), plays: count(counts.plays) }
  let isChanged = isAhead(digest, device)
  device.ms = Math.max(device.ms, digest.ms)
  device.plays = Math.max(device.plays, digest.plays)
  const since = count(counts.since)
  if (since && since < (device.since ?? Infinity)) {
    device.since = since
    isChanged = true
  }
  for (const [day, value] of Object.entries(isRecord(counts.days) ? counts.days : {})) {
    const ms = count(value)
    if (!dayRxp.test(day) || ms <= (device.days.get(day)?.ms ?? 0)) continue
    device.days.set(day, { ms, revision })
    isChanged = true
  }
  for (const item of Array.isArray(counts.songs) ? counts.songs : []) {
    const song = parseSong(item)
    if (!song) continue
    const old = device.songs.get(songKey(song))
    if (old ? !isAhead(song, old) : !song.ms && !song.plays) continue
    device.songs.set(songKey(song), { ...song, ms: Math.max(song.ms, old?.ms ?? 0), plays: Math.max(song.plays, old?.plays ?? 0), revision })
    isChanged = true
  }
  return isChanged
}

export class ListeningTimeStore {
  private readonly directory: string
  private readonly devices = new Map<string, Device>()
  private readonly unsaved = new Set<Device>()
  private loading: Promise<void> | null = null
  private saving: Promise<void> = Promise.resolve()
  private timeout: NodeJS.Timeout | null = null

  constructor(directory: string) {
    this.directory = directory
  }

  /** 有文件读不出来时会抛出异常：这时不能同步，客户端会以为那些设备已经不在了 */
  async load() {
    this.loading ??= this.read().catch(error => {
      this.loading = null
      throw error
    })
    await this.loading
  }

  private async read() {
    const names = await fs.readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code == 'ENOENT') return []
      throw error
    })
    const devices: Device[] = []
    for (const name of names.filter(name => fileRxp.test(name))) {
      const filename = path.join(this.directory, name)
      const raw = await fs.readFile(filename, 'utf8')
      try {
        devices.push(this.decode(raw))
      } catch (error) {
        // 留着原文件以便人工恢复；设备下次连接会把自己的计数重新传上来
        const backup = `${filename}.corrupt-${Date.now()}`
        await fs.rename(filename, backup)
        syncLog.error('Recovered invalid listening time file', backup, error instanceof SyntaxError ? 'invalid JSON' : error)
      }
    }
    for (const device of devices) this.devices.set(device.id, device)
  }

  private decode(raw: string): Device {
    const file = JSON.parse(raw) as unknown
    if (!isRecord(file) || file.version !== 1 || typeof file.id != 'string' || !idRxp.test(file.id) || !isRecord(file.days) || !Array.isArray(file.songs)) throw new Error('Invalid listening time file')
    const device = createDevice(file.id)
    device.name = text(file.name)
    merge(device, file, 0)
    return device
  }

  /** from 之后变化的部分，不给 from 时是完整的内容 */
  private getUpdate(device: Device, from?: number): Update {
    const isChanged = (item: { revision: number }) => from == null || item.revision > from
    const update: Update = {
      id: device.id,
      name: device.name,
      revision: getRevision(device),
      ms: device.ms,
      plays: device.plays,
      days: Object.fromEntries([...device.days].filter(([, item]) => isChanged(item)).map(([day, item]) => [day, item.ms])),
      songs: [...device.songs.values()].filter(isChanged).map(({ revision, ...song }) => song),
    }
    if (device.since) update.since = device.since
    if (from != null) update.from = getRevision(device, from)
    return update
  }

  /** 客户端手里的数据和服务端差在哪里 */
  compare(state: unknown, name: string): ServerState {
    const known = isRecord(state) && isRecord(state.known) ? state.known : {}
    const result: ServerState = { name, revisions: {}, updates: [] }
    for (const device of this.devices.values()) {
      const revision = getRevision(device)
      result.revisions[device.id] = revision
      const mine = isRecord(known[device.id]) ? known[device.id] as Record<string, unknown> : {}
      if (mine.revision === revision || (typeof mine.hash == 'number' && mine.hash === getHash(device))) continue
      const [epoch, from] = typeof mine.revision == 'string' ? mine.revision.split(':') : []
      result.updates.push(this.getUpdate(device, epoch === device.epoch && Number(from) < device.revision ? Number(from) : undefined))
    }
    return result
  }

  private saveLater(device: Device) {
    this.unsaved.add(device)
    this.timeout ??= setTimeout(() => { void this.flush() }, saveDelay)
  }

  /**
   * 收下客户端上传的变化，返回要通知其他设备的变化，每份的新版本也在里面。
   * 客户端必须知道服务端现有的内容，也就是 from 要和现在的版本相同，否则不收，返回 null。
   * known 是客户端已经收到的各个版本，它靠这些内容去掉重复的历史，缺了相关的就可能多算，也不收。
   */
  push(input: unknown, name: string, known?: Record<string, string>): Update[] | null {
    if (!isRecord(input) || typeof input.id != 'string' || !idRxp.test(input.id)) throw new Error('invalid listening time upload')
    const { id } = input
    const old = this.devices.get(id)
    if (input.from !== (old ? getRevision(old) : '')) return null
    const group = [...this.devices.values()].filter(other => other !== old && isSameGroup(other.id, id))
    if ((known != null || !old) && group.some(other => known?.[other.id] != getRevision(other))) return null
    if (known && !old && [...this.devices.keys()].some(id => !known[id])) return null

    if (!old && !count(input.ms) && !count(input.plays)) return []
    if (!old && this.devices.size >= maxDevices) throw new Error('too many listening time devices')
    const device = old ?? createDevice(id)
    const from = device.revision
    const revision = from + 1
    const deviceName = text(input.name) || name
    const isRenamed = device.name != deviceName
    device.name = deviceName
    if (!merge(device, input, revision) && !isRenamed) return []

    device.revision = revision
    this.devices.set(id, device)
    this.saveLater(device)
    if (old) return [this.getUpdate(device, from)]
    // 新分出来的这份里，可能有同组的设备还没来得及上传的内容。同组的版本都往前走一格，
    // 它们接着上传时会接不上，重新交换后就能看到这份
    return [this.getUpdate(device), ...group.map(other => {
      other.revision++
      return this.getUpdate(other, other.revision - 1)
    })]
  }

  /** 存盘失败只记日志：内存里还有，设备下次连接也会补传 */
  async flush() {
    if (this.timeout) clearTimeout(this.timeout)
    this.timeout = null
    this.saving = this.saving.then(async() => {
      for (const device of [...this.unsaved]) {
        this.unsaved.delete(device)
        const { revision, ...counts } = this.getUpdate(device)
        try {
          await fs.mkdir(this.directory, { recursive: true })
          await writeFileAtomic(path.join(this.directory, `${device.id}.json`), JSON.stringify({ version: 1, ...counts }))
        } catch (error) {
          this.unsaved.add(device)
          syncLog.error('Save listening time failed', this.directory, device.name, error)
        }
      }
    })
    await this.saving
  }
}
