import path from 'node:path'
import { File } from '@/constants'
import { getUserSpace } from '@/user'
import { syncLog } from '@/utils/log4js'
import { ListeningTimeStore } from './store'

type Update = LX.Sync.ListeningTime.Update

interface User {
  store: ListeningTimeStore
  connections: Set<LX.Socket>
  /** 已经拿到现有数据、之后的变化都要通知的连接 */
  receivers: Set<LX.Socket>
}
// 不放在 UserSpace 里：它在最后一台设备断开后随时可能重建，两个实例会互相覆盖对方的文件
const users = new Map<string, User>()
/** 一个连接上同时只能有一次交换，后来的排在后面 */
const exchanges = new WeakMap<LX.Socket, Promise<void>>()
/** 交换期间别的设备又上传了相关的计数就重来，正常情况下一两次就够 */
const maxTries = 10

export const isEnabled = () => global.lx.config['listeningTime.enabled']

const getUser = (socket: LX.Socket): User => {
  const name = socket.userInfo.name
  let user = users.get(name)
  if (!user) {
    const store = new ListeningTimeStore(path.join(getUserSpace(name).dataManage.userDir, File.listeningTimeDir))
    users.set(name, user = { store, connections: new Set(), receivers: new Set() })
  }
  return user
}

const addConnection = (socket: LX.Socket) => {
  const user = getUser(socket)
  if (user.connections.has(socket)) return user
  user.connections.add(socket)
  socket.onClose(() => {
    user.connections.delete(socket)
    user.receivers.delete(socket)
    if (user.connections.size) return
    void user.store.flush().then(() => {
      if (!user.connections.size && users.get(socket.userInfo.name) === user) users.delete(socket.userInfo.name)
    })
  })
  return user
}

/** 收下上传的计数并通知其他设备，返回变化了的各份计数的新版本；有接不上的返回 null。known 见 store.push */
const receive = (socket: LX.Socket, user: User, uploads: LX.Sync.ListeningTime.Upload[], known?: Record<string, string>) => {
  const updates: Update[] = []
  let isRefused = false
  for (const upload of uploads) {
    const changes = user.store.push(upload, socket.keyInfo.deviceName, known)
    if (!changes) isRefused = true
    for (const update of changes ?? []) {
      updates.push(update)
      if (known) known[update.id] = update.revision
    }
  }
  for (const receiver of updates.length ? user.receivers : []) {
    if (receiver === socket) continue
    // 没送到也不要紧，设备下次连接时会补上，RPC 层已经记了日志
    receiver.remoteQueueListeningTime.onListeningSyncUpdate(updates).catch(() => {})
  }
  return isRefused ? null : Object.fromEntries(updates.map(({ id, revision }) => [id, revision]))
}

const exchange = async(socket: LX.Socket, user: User) => {
  const remote = socket.remoteQueueListeningTime
  await user.store.load()
  for (let i = 0; i < maxTries; i++) {
    const state = user.store.compare(await remote.listening_sync_get_state(), socket.keyInfo.deviceName)
    const uploads = remote.listening_sync_apply(state)
    // 同一队列里的调用按顺序到达：这之后的变化，设备会在收完现有数据后收到
    user.receivers.add(socket)
    const revisions = receive(socket, user, await uploads, state.revisions)
    if (!revisions) continue
    await remote.listening_sync_finished(revisions)
    return
  }
  throw new Error('the counts keep changing')
}

export const sync = async(socket: LX.Socket) => {
  if (!isEnabled() || !socket.feature.listeningTime || socket.readyState != 1) return
  const user = addConnection(socket)
  const task = (exchanges.get(socket) ?? Promise.resolve()).then(async() => {
    if (socket.readyState != 1) return
    socket.moduleReadys.listeningTime = false
    await exchange(socket, user)
    socket.moduleReadys.listeningTime = true
  }).catch(error => {
    user.receivers.delete(socket)
    syncLog.warn('Listening time sync failed', socket.userInfo.name, socket.keyInfo.deviceName, error)
  })
  exchanges.set(socket, task)
  await task
}

export const handler: LX.Sync.ServerSyncHandlerListeningTimeActions<LX.Socket> = {
  async listening_sync_push(socket, upload) {
    const user = users.get(socket.userInfo.name)
    if (!user?.receivers.has(socket)) throw new Error('listening time sync is not ready')
    const revisions = receive(socket, user, [upload])
    if (revisions) return revisions[upload.id] ?? upload.from
    // 设备不知道服务端现在的内容：重新交换一次，由它决定怎么接下去
    void sync(socket)
    return null
  },
}
