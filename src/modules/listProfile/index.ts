import { isDeepStrictEqual } from 'node:util'
import { getUserSpace } from '@/user'
import { syncLog } from '@/utils/log4js'
import { afterListCalls } from '../list/sync/queue'
import { mergeSnapshots, normalizeSnapshot, type ProfileSnapshot } from './snapshot'

export { ProfileStore } from './store'

interface Round {
  dirty: boolean
  promise: Promise<void>
  epoch: number
  provisionalBase?: ProfileSnapshot
}
const rounds = new WeakMap<LX.Socket, Round>()
const epochs = new WeakMap<LX.Socket, number>()
const scheduled = new WeakMap<LX.Socket, NodeJS.Timeout>()
const devices = new Map<string, Map<string, LX.Socket>>()
let server: LX.SocketServer | undefined

export const isEnabled = () => global.lx.config['listProfile.enabled'] === true
const epochOf = (socket: LX.Socket) => epochs.get(socket) ?? 0
const current = (socket: LX.Socket) => devices.get(socket.userInfo.name)?.get(socket.keyInfo.clientId) === socket
const available = (socket: LX.Socket) => isEnabled() && socket.readyState == 1 && !socket.profilePaused && socket.moduleReadys.list && socket.feature.listProfile
const listIds = async(userName: string) => {
  const data = await getUserSpace(userName).listManage.getListData()
  return ['default', 'love', ...data.userList.map(list => list.id)]
}
export const stop = (socket: LX.Socket) => {
  epochs.set(socket, epochOf(socket) + 1)
  clearTimeout(scheduled.get(socket))
  scheduled.delete(socket)
  socket.moduleReadys.listProfile = false
}

const watched = new WeakSet<LX.Socket>()
export const watchConnection = (socket: LX.Socket) => {
  if (watched.has(socket) || socket.readyState != 1) return
  watched.add(socket)
  const name = socket.userInfo.name
  const id = socket.keyInfo.clientId
  const clients = devices.get(name) ?? new Map<string, LX.Socket>()
  devices.set(name, clients)
  const previous = clients.get(id)
  if (previous) stop(previous)
  clients.set(id, socket)
  socket.onClose(() => {
    stop(socket)
    if (clients.get(id) !== socket) return
    clients.delete(id)
    if (!clients.size) devices.delete(name)
  })
}

export const pause = (socket: LX.Socket, reason: unknown) => {
  if (socket.profilePaused || socket.readyState != 1) return
  socket.profilePaused = true
  stop(socket)
  syncLog.warn('Playlist profile sync paused', socket.userInfo.name, socket.keyInfo.deviceName, socket.keyInfo.clientId, reason)
}

export const rememberMode = async(socket: LX.Socket, mode: LX.Sync.List.SyncMode) => {
  if (!isEnabled() || !socket.feature.listProfile || socket.profilePaused) return
  watchConnection(socket)
  const epoch = epochOf(socket)
  const active = () => current(socket) && epochOf(socket) == epoch && socket.readyState == 1
  if (!active()) return
  socket.profileSyncMode = mode
  try {
    await getUserSpace(socket.userInfo.name).profileStore.setPendingMode(socket.keyInfo.clientId, mode, active)
  } catch (error) {
    if (active()) pause(socket, error)
  }
}

const changed = (userName: string, except: LX.Socket) => {
  for (const client of server?.clients ?? []) {
    if (client !== except && client.userInfo?.name == userName) request(client)
  }
}
const syncRound = async(socket: LX.Socket, round: Round) => {
  const epoch = round.epoch
  const active = () => !!available(socket) && current(socket) && epochOf(socket) == epoch
  const check = () => { if (!active()) throw new Error('Playlist profile session ended') }
  check()
  const name = socket.userInfo.name
  const id = socket.keyInfo.clientId
  const store = getUserSpace(name).profileStore
  const remote = normalizeSnapshot(await afterListCalls(socket, () => {
    check()
    return socket.remoteQueueListProfile.profile_sync_get()
  }))
  check()
  const { snapshot: local, shared, pendingMode, skipped } = await store.readForRound(async() => listIds(name), id)
  const direction = socket.profileSyncMode ?? shared?.mode ?? pendingMode ?? 'merge_local_remote'
  // The client may edit while applying even an initial overwrite. Rebase that
  // edit on the proposal it actually received before committing a common base.
  const mode = round.provisionalBase ? direction.replace('overwrite_', 'merge_') : direction
  check()
  const eligible = skipped.size ? {
    ...remote,
    listIds: remote.listIds.filter(id => !skipped.has(id)),
    profiles: Object.fromEntries(Object.entries(remote.profiles).filter(([id]) => !skipped.has(id))),
  } : remote
  const next = mergeSnapshots(local, eligible, round.provisionalBase ?? shared?.snapshot, mode, local.listIds)
  const applied = await store.apply(local, next, async() => listIds(name), active)
  if (!isDeepStrictEqual(local, applied)) changed(name, socket)
  check()
  const proposal = store.forPeer(applied, remote, skipped)
  const acknowledged = normalizeSnapshot(await socket.remoteQueueListProfile.profile_sync_apply(remote, proposal))
  check()
  if (!isDeepStrictEqual(proposal.profiles, acknowledged.profiles)) {
    round.provisionalBase = applied
    return true
  }
  await store.acknowledge(id, applied, direction, active)
  check()
  socket.profileSyncMode = undefined
  if (!isDeepStrictEqual(await store.getSnapshot(async() => listIds(name)), applied)) round.dirty = true
  return false
}

// Only self-divergence holds up this exchange. An outside notification starts
// one coalesced follow-up after completion, allowing negotiation to finish.
const run = async(socket: LX.Socket): Promise<void> => {
  const epoch = epochOf(socket)
  const active = rounds.get(socket)
  if (active) {
    await active.promise
    if (epoch != active.epoch && epochOf(socket) == epoch) await run(socket)
    return
  }
  const state: Round = { dirty: false, epoch, promise: Promise.resolve() }
  rounds.set(socket, state)
  state.promise = (async() => {
    let retries = 0
    while (await syncRound(socket, state)) {
      if (++retries > 20) throw new Error('Playlist profile sync did not converge')
    }
  })().catch(error => {
    if (epochOf(socket) == epoch && current(socket)) pause(socket, error)
  }).finally(() => {
    rounds.delete(socket)
    if (state.dirty && epochOf(socket) == epoch) request(socket)
  })
  return state.promise
}

const request = (socket: LX.Socket) => {
  if (!socket.moduleReadys?.listProfile || !available(socket) || !current(socket)) return
  const round = rounds.get(socket)
  if (round && round.epoch == epochOf(socket)) {
    round.dirty = true
    return
  }
  if (scheduled.has(socket)) return
  scheduled.set(socket, setTimeout(() => {
    scheduled.delete(socket)
    void run(socket)
  }, 10))
}

export const handler = {
  async profile_sync_request(socket: LX.Socket) {
    request(socket)
  },
}

export const sync = async(socket: LX.Socket) => {
  if (!available(socket)) return
  watchConnection(socket)
  if (!current(socket)) return
  const epoch = epochOf(socket)
  const active = () => current(socket) && epochOf(socket) == epoch && available(socket)
  socket.moduleReadys.listProfile = false
  try {
    const user = getUserSpace(socket.userInfo.name)
    await user.profileStore.pruneDevices(id => Object.prototype.hasOwnProperty.call(user.dataManage.devicesInfo.clients, id))
    if (!active()) return
    await run(socket)
    if (!active()) return
    socket.moduleReadys.listProfile = true
    await socket.remoteQueueListProfile.profile_sync_finished()
    if (active()) await run(socket)
  } catch (error) {
    if (active()) pause(socket, error)
  }
}

export const notifyListChanged = (socket: LX.Socket) => { request(socket) }

let unregister: (() => void) | undefined
export const unregisterEvent = () => {
  unregister?.()
  unregister = undefined
  server = undefined
}
export const registerEvent = (wss: LX.SocketServer) => {
  unregisterEvent()
  if (!isEnabled()) return
  server = wss
  const reconcile = async(name: string, removedIds: string[], source?: LX.Socket) => {
    const epoch = source && epochOf(source)
    try {
      const store = getUserSpace(name).profileStore
      if (await store.isInitialized()) await store.reconcile(async() => listIds(name), removedIds)
    } catch (error) {
      if (source?.feature.listProfile && epochOf(source) == epoch) pause(source, error)
      else syncLog.warn('Playlist profile membership save failed', name, error)
    }
  }
  const created = async(name: string, _position: number, _lists: unknown, _remote: boolean, source?: LX.Socket) => reconcile(name, [], source)
  const removed = async(name: string, ids: string[], _remote: boolean, source?: LX.Socket) => reconcile(name, ids, source)
  const overwritten = async(name: string, _data: unknown, _remote: boolean, source?: LX.Socket) => reconcile(name, [], source)
  global.event_list.on('list_create', created)
  global.event_list.on('list_remove', removed)
  global.event_list.on('list_data_overwrite', overwritten)
  unregister = () => {
    global.event_list.off('list_create', created)
    global.event_list.off('list_remove', removed)
    global.event_list.off('list_data_overwrite', overwritten)
  }
}
