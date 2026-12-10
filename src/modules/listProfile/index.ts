import { getUserSpace } from '@/user'
import { SYNC_CLOSE_CODE } from '@/constants'
import { mergeSnapshots, normalizeSnapshot, snapshotsEqual } from './snapshot'

export { ProfileStore } from './store'

interface Round { dirty: boolean, promise: Promise<void>, epoch: number }
const rounds = new WeakMap<LX.Socket, Round>()
const epochs = new WeakMap<LX.Socket, number>()
const watched = new WeakSet<LX.Socket>()
let server: LX.SocketServer | undefined

export const isEnabled = () => global.lx.config['listProfile.enabled'] === true

const listIds = async(userName: string) => {
  const data = await getUserSpace(userName).listManage.getListData()
  return ['default', 'love', ...data.userList.map(list => list.id)]
}
const assertEnabled = (socket: LX.Socket, epoch: number) => {
  if (!isEnabled() || socket.readyState != 1 || !socket.moduleReadys.list || !socket.feature.listProfile || (epochs.get(socket) ?? 0) != epoch) {
    throw new Error('Playlist profile sync disabled or list not ready')
  }
}
export const stop = (socket: LX.Socket) => {
  epochs.set(socket, (epochs.get(socket) ?? 0) + 1)
  socket.moduleReadys.listProfile = false
}
const changed = (userName: string, except?: LX.Socket) => {
  for (const client of server?.clients ?? []) {
    if (client !== except && client.userInfo?.name == userName) request(client)
  }
}
const syncRound = async(socket: LX.Socket, epoch: number) => {
  assertEnabled(socket, epoch)
  const userName = socket.userInfo.name
  const store = getUserSpace(userName).profileStore
  // Drain earlier list messages before sampling metadata that depends on them.
  await socket.remoteQueueList.list_sync_get_md5()
  assertEnabled(socket, epoch)
  const remote = normalizeSnapshot(await socket.remoteQueueListProfile.profile_sync_get())
  assertEnabled(socket, epoch)
  const local = await store.getSnapshot(async() => listIds(userName))
  const shared = await store.getShared(socket.keyInfo.clientId)
  assertEnabled(socket, epoch)
  const mode = socket.profileSyncMode ?? shared?.mode ?? 'merge_local_remote'
  const next = mergeSnapshots(local, remote, shared?.snapshot, mode)
  const applied = await store.apply(local, next, async() => listIds(userName))
  if (!snapshotsEqual(local, applied)) changed(userName, socket)
  assertEnabled(socket, epoch)
  const acknowledged = normalizeSnapshot(await socket.remoteQueueListProfile.profile_sync_apply(remote, applied))
  assertEnabled(socket, epoch)
  await store.acknowledge(socket.keyInfo.clientId, applied, mode)
  assertEnabled(socket, epoch)
  socket.profileSyncMode = undefined
  const current = await store.getSnapshot(async() => listIds(userName))
  return !snapshotsEqual({ ...applied, listIds: [] }, { ...acknowledged, listIds: [] }) || !snapshotsEqual(current, applied)
}
const run = async(socket: LX.Socket): Promise<void> => {
  const epoch = epochs.get(socket) ?? 0
  const active = rounds.get(socket)
  if (active) {
    if (active.epoch == epoch) { active.dirty = true; return active.promise }
    await active.promise.catch(() => {})
    return run(socket)
  }
  const state: Round = { dirty: true, epoch, promise: Promise.resolve() }
  rounds.set(socket, state)
  state.promise = (async() => {
    let attempts = 0
    while (state.dirty) {
      assertEnabled(socket, epoch)
      if (++attempts > 20) throw new Error('Playlist profile sync did not converge')
      state.dirty = false
      if (await syncRound(socket, epoch)) state.dirty = true
    }
  })().finally(() => { if (rounds.get(socket) === state) rounds.delete(socket) })
  return state.promise
}
const request = (socket: LX.Socket) => {
  if (!isEnabled() || !socket.moduleReadys?.listProfile || !socket.moduleReadys.list || !socket.feature.listProfile || socket.readyState != 1) return
  const epoch = epochs.get(socket) ?? 0
  void run(socket).catch(error => {
    if ((epochs.get(socket) ?? 0) != epoch) return
    console.error('Playlist profile sync failed:', error)
    stop(socket)
    socket.close(SYNC_CLOSE_CODE.failed)
  })
}
export const handler = {
  async profile_sync_request(socket: LX.Socket) {
    if (!socket.moduleReadys.listProfile) throw new Error('Playlist profile sync is not enabled')
    assertEnabled(socket, epochs.get(socket) ?? 0)
    request(socket)
  },
}
export const sync = async(socket: LX.Socket) => {
  if (!watched.has(socket)) {
    watched.add(socket)
    socket.onClose(() => { stop(socket) })
  }
  const epoch = epochs.get(socket) ?? 0
  socket.moduleReadys.listProfile = false
  await run(socket)
  assertEnabled(socket, epoch)
  // Allow the client's finished callback to request another round immediately.
  socket.moduleReadys.listProfile = true
  try {
    await socket.remoteQueueListProfile.profile_sync_finished()
    assertEnabled(socket, epoch)
    await run(socket)
  } catch (error) {
    socket.moduleReadys.listProfile = false
    throw error
  }
}

// Called after list:1 has acknowledged an action, so profile deletion cannot
// race an outstanding list action on that device's separate RPC queue.
export const notifyListChanged = (socket: LX.Socket) => { request(socket) }

let unregister: (() => void) | undefined
export const unregisterEvent = () => { unregister?.(); unregister = undefined; server = undefined }
export const registerEvent = (wss: LX.SocketServer) => {
  unregisterEvent()
  if (!isEnabled()) return
  server = wss
  const reconcile = (userName: string, removedIds: string[] = []) => {
    const store = getUserSpace(userName).profileStore
    void store.isInitialized().then(async initialized => {
      if (initialized) await store.reconcile(async() => listIds(userName), removedIds)
    }).catch(error => {
      console.error('Playlist profile membership save failed:', error)
      for (const socket of wss.clients) {
        if (socket.userInfo?.name != userName || !socket.feature.listProfile) continue
        stop(socket)
        socket.close(SYNC_CLOSE_CODE.failed)
      }
    })
  }
  const created = async(name: string) => { reconcile(name) }
  const removed = async(name: string, ids: string[]) => { reconcile(name, ids) }
  global.event_list.on('list_create', created)
  global.event_list.on('list_remove', removed)
  global.event_list.on('list_data_overwrite', created)
  unregister = () => {
    global.event_list.off('list_create', created)
    global.event_list.off('list_remove', removed)
    global.event_list.off('list_data_overwrite', created)
  }
}
