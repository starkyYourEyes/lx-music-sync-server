import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { filterFileName, toMD5 } from '@/utils'
import { createSaver, readJSONFile, writeFileAtomic } from '@/utils/atomicFile'
import { syncLog } from '@/utils/log4js'
import { File } from '@/constants'


interface ServerInfo {
  serverId: string
  version: number
}
interface DevicesInfo {
  userName: string
  clients: Record<string, LX.Sync.KeyInfo>
}
const isRecord = (data: unknown) => typeof data == 'object' && data !== null && !Array.isArray(data)

const serverInfoFilePath = path.join(global.lx.dataPath, File.serverInfoJSON)
const saveServerInfoThrottle = createSaver(serverInfoFilePath, async() => writeFileAtomic(serverInfoFilePath, JSON.stringify(serverInfo)))
const createServerInfo = (): ServerInfo => {
  saveServerInfoThrottle()
  return {
    serverId: randomBytes(4 * 4).toString('base64'),
    version: 2,
  }
}
const serverInfo = readJSONFile<ServerInfo>(serverInfoFilePath, data => typeof data?.serverId == 'string') ?? createServerInfo()
export const getServerId = (): string => {
  return serverInfo.serverId
}
export const getVersion = () => {
  return serverInfo.version ?? 1
}
export const setVersion = (version: number) => {
  serverInfo.version = version
  saveServerInfoThrottle()
}

export const getUserDirname = (userName: string) => `${filterFileName(userName)}_${toMD5(userName).substring(0, 6)}`

export const getUserConfig = (userName: string): Required<LX.User> => {
  const user = global.lx.config.users.find(u => u.name == userName)
  if (!user) throw new Error('user not found: ' + userName)
  return {
    maxSnapshotNum: global.lx.config.maxSnapshotNum,
    'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
    ...user,
  }
}


const readDevicesInfo = (filename: string) => {
  return readJSONFile<DevicesInfo>(filename, data => typeof data?.userName == 'string' && isRecord(data.clients))
}

// 读取所有用户目录下的devicesInfo信息，建立clientId与用户的对应关系，用于非首次连接
const deviceUserMap = new Map<string, string>()
/** 还没有读到的用户目录。一个用户的文件读不出来（没有权限、磁盘出错），不影响其他用户 */
const unreadDirnames = new Set(fs.readdirSync(global.lx.userPath))
const readDeviceUsers = () => {
  let error: Error | undefined
  for (const dirname of unreadDirnames) {
    try {
      const devicesInfo = readDevicesInfo(path.join(global.lx.userPath, dirname, File.userDevicesJSON))
      unreadDirnames.delete(dirname)
      if (!devicesInfo?.userName || getUserDirname(devicesInfo.userName) != dirname) continue
      for (const device of Object.values(devicesInfo.clients)) deviceUserMap.set(device.clientId, devicesInfo.userName)
    } catch (err) {
      syncLog.error('Read devices failed', dirname, err)
      // 混在里面的文件，不是用户目录
      if ((err as NodeJS.ErrnoException).code == 'ENOTDIR') unreadDirnames.delete(dirname)
      else error = err as Error
    }
  }
  return error
}
readDeviceUsers()
export const getUserName = (clientId: string | null): string | null => {
  if (!clientId) return null
  if (!deviceUserMap.has(clientId)) {
    // 可能是之前没读到的，再读一次。还是读不出来就不知道它有没有配对过，不能算作登录失败：重试几次就会封掉 IP
    const error = readDeviceUsers()
    if (error && !deviceUserMap.has(clientId)) throw error
  }
  return deviceUserMap.get(clientId) ?? null
}
export const setUserName = (clientId: string, dir: string) => {
  deviceUserMap.set(clientId, dir)
}
export const deleteUserName = (clientId: string) => {
  deviceUserMap.delete(clientId)
}

export const createClientKeyInfo = (deviceName: string, isMobile: boolean): LX.Sync.KeyInfo => {
  const keyInfo: LX.Sync.KeyInfo = {
    clientId: randomBytes(4 * 4).toString('base64'),
    key: randomBytes(16).toString('base64'),
    deviceName,
    isMobile,
    lastConnectDate: 0,
  }
  return keyInfo
}

export class UserDataManage {
  userName: string
  userDir: string
  devicesFilePath: string
  devicesInfo: DevicesInfo
  private readonly saveDevicesInfoThrottle: () => void

  getAllClientKeyInfo = () => {
    return Object.values(this.devicesInfo.clients).sort((a, b) => (b.lastConnectDate ?? 0) - (a.lastConnectDate ?? 0))
  }

  saveClientKeyInfo = (keyInfo: LX.Sync.KeyInfo) => {
    if (this.devicesInfo.clients[keyInfo.clientId] == null && Object.keys(this.devicesInfo.clients).length > 101) {
      throw new Error(`max keys for user ${this.userName}: remove an old device before pairing`)
    }
    this.devicesInfo.clients[keyInfo.clientId] = keyInfo
    this.saveDevicesInfoThrottle()
  }

  getClientKeyInfo = (clientId: string | null): LX.Sync.KeyInfo | null => {
    if (!clientId) return null
    return this.devicesInfo.clients[clientId] ?? null
  }

  removeClientKeyInfo = async(clientId: string) => {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.devicesInfo.clients[clientId]
    this.saveDevicesInfoThrottle()
  }

  isIncluedsClient = (clientId: string) => {
    return Object.values(this.devicesInfo.clients).some(client => client.clientId == clientId)
  }

  constructor(userName: string) {
    this.userName = userName
    this.userDir = path.join(global.lx.userPath, getUserDirname(userName))
    this.devicesFilePath = path.join(this.userDir, File.userDevicesJSON)
    this.devicesInfo = readDevicesInfo(this.devicesFilePath) ?? { userName, clients: {} }

    this.saveDevicesInfoThrottle = createSaver(this.devicesFilePath, async() => writeFileAtomic(this.devicesFilePath, JSON.stringify(this.devicesInfo)))
  }
}
// type UserDataManages = Map<string, UserDataManage>

// export const createUserDataManage = (user: LX.UserConfig) => {
//   const manage = Object.create(userDataManage) as typeof userDataManage
//   manage.userDir = user.dataPath
// }
