import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import defaultConfig from '../src/defaultConfig'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-profile-session-'))
global.lx = {
  logPath: path.join(root, 'logs'), dataPath: root, userPath: path.join(root, 'users'),
  config: { ...defaultConfig, serverName: 'test', 'listProfile.enabled': true, users: [] },
}
fs.mkdirSync(global.lx.userPath, { recursive: true })
const { getUserSpace, getUserDirname } = require('../src/user')
const { createModuleEvent } = require('../src/event')
const protocol = require('../src/modules/listProfile/snapshot')
createModuleEvent()
for (const name of ['alice', 'bob', 'legacy']) {
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath, { recursive: true })
  global.lx.config.users.push({ name, password: 'pw', dataPath })
}
test.after(async() => {
  // list:1 flushes its snapshot index on a throttle.
  for (const name of ['alice', 'bob']) {
    const user = getUserSpace(name)
    const expected = await user.listManage.snapshotDataManage.getSnapshotInfo()
    if (!expected.latest) continue
    await settle(async() => {
      try {
        return JSON.stringify(JSON.parse(fs.readFileSync(user.listManage.snapshotDataManage.snapshotInfoFilePath, 'utf8'))) == JSON.stringify(expected)
      } catch { return false }
    })
  }
  fs.rmSync(root, { recursive: true, force: true })
})
const snap = (description: string) => protocol.normalizeSnapshot({ version: 1, listIds: ['default', 'love', 'one'], profiles: { one: { description } } })
const clients = new Set<any>()
const socket = (name: string, id: string) => {
  let remote = snap('base')
  const closers: Array<() => void> = []
  const value: any = {
    readyState: 1, feature: { list: {}, listProfile: {} }, moduleReadys: { list: true, listProfile: false },
    userInfo: { name }, keyInfo: { clientId: id },
    onClose: (fn: () => void) => { closers.push(fn) },
    close() {
      this.readyState = 3
      clients.delete(this)
      closers.forEach(fn => fn())
    },
    broadcast: (fn: (client: any) => void) => { for (const client of clients) fn(client) },
    remoteQueueList: { list_sync_get_md5: async() => '' },
    remoteQueueListProfile: {
      profile_sync_get: async() => remote,
      profile_sync_apply: async(base: any, next: any) => remote = protocol.rebaseSnapshot(remote, next, base),
      profile_sync_finished: async() => {},
    },
    read: () => remote,
    edit: (description: string) => { remote = snap(description) },
  }
  getUserSpace(name).dataManage.devicesInfo.clients[id] = value.keyInfo
  clients.add(value)
  return value
}
const initialize = async(name: string) => {
  const user = getUserSpace(name)
  await user.listManage.getListData()
  await user.listManage.listDataManage.listDataOverwrite({ defaultList: [], loveList: [], userList: [{ id: 'one', name: 'One', source: null, sourceListId: null, locationUpdateTime: null, list: [] } as any] })
  return user
}
const settle = async(check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('profile exchange failed to converge')
}

test('failed peer acknowledgement leaves last durable base unchanged, then reconnect merges edits', async() => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('alice')
  const peer = socket('alice', 'failed-ack')
  await module.sync(peer)
  const previous = await user.profileStore.getShared('failed-ack')
  peer.edit('offline edit')
  peer.moduleReadys.listProfile = false
  peer.remoteQueueListProfile.profile_sync_apply = async() => { throw new Error('disk full') }
  await module.sync(peer)
  assert.equal(peer.readyState, 1)
  await module.handler.profile_sync_request(peer)
  assert.deepEqual(await user.profileStore.getShared('failed-ack'), previous)
  assert.equal(peer.moduleReadys.listProfile, false)
  peer.close()
  const reconnect = socket('alice', 'failed-ack')
  reconnect.edit('offline edit')
  await module.sync(reconnect)
  assert.equal(reconnect.read().profiles.one.description, 'offline edit')
  reconnect.close()
})

test('online changes reach another device for the same user and never another user', async() => {
  const module = require('../src/modules/listProfile')
  await initialize('bob')
  const first = socket('alice', 'desktop')
  const second = socket('alice', 'phone')
  const other = socket('bob', 'other')
  module.registerEvent({ clients })
  try {
    await module.sync(first)
    await module.sync(second)
    await module.sync(other)
    first.edit('shared edit')
    await module.handler.profile_sync_request(first)
    await settle(async() => second.read().profiles.one.description == 'shared edit')
    assert.equal(other.read().profiles.one.description, 'base')
  } finally {
    first.close(); second.close(); other.close()
    module.unregisterEvent()
  }
})

test('disabling list sync while an RPC is pending prevents readiness and acknowledgement', async() => {
  const module = require('../src/modules/listProfile')
  const peer = socket('alice', 'disabled')
  let unblock!: () => void
  let entered!: () => void
  const blocked = new Promise<void>(resolve => { unblock = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  const get = peer.remoteQueueListProfile.profile_sync_get
  peer.remoteQueueListProfile.profile_sync_get = async() => { entered(); await blocked; return get() }
  const pending = module.sync(peer)
  await started
  module.stop(peer)
  peer.moduleReadys.list = false
  unblock()
  await pending
  assert.equal(peer.moduleReadys.listProfile, false)
  assert.equal(await getUserSpace('alice').profileStore.getShared('disabled'), undefined)
  peer.close()
})

test('negotiation and capability changes synchronize lists before profiles and skip old peers', async() => {
  const { modules, featureVersion } = require('../src/modules')
  const { sync } = require('../src/server/sync/sync')
  const handler = require('../src/server/sync/handler').default
  const oldList = modules.list
  const oldProfile = modules.listProfile
  const calls: string[] = []
  let listFails = false
  modules.list = { ...oldList, sync: async(peer: any) => {
    calls.push('list')
    if (listFails) throw new Error('list failed')
    peer.moduleReadys.list = true
  } }
  modules.listProfile = { ...oldProfile, sync: async(peer: any) => {
    assert.equal(peer.moduleReadys.list, true)
    calls.push('profiles')
    peer.moduleReadys.listProfile = true
  } }
  const peer = socket('alice', 'negotiation')
  let supported: Record<string, unknown> = { list: {}, listProfile: {} }
  peer.remote = { getEnabledFeatures: async(_type: string, versions: LX.Sync.SupportedFeatures) => {
    assert.deepEqual(versions, { list: 1, listProfile: 1, dislike: 1, party: 1, listeningTime: 1 })
    return supported
  }, finished: async() => { calls.push('finished') } }
  try {
    assert.equal(featureVersion.listProfile, 1)
    peer.moduleReadys.list = false
    await sync(peer)
    assert.deepEqual(calls.splice(0), ['list', 'profiles', 'finished'])
    await handler.onFeatureChanged(peer, { list: false })
    assert.equal(peer.moduleReadys.listProfile, false)
    assert.equal(peer.moduleReadys.list, false)
    await handler.onFeatureChanged(peer, { list: {} })
    assert.deepEqual(calls.splice(0), ['list', 'profiles'])
    await handler.onFeatureChanged(peer, { listProfile: false })
    assert.equal(peer.moduleReadys.list, true)
    assert.equal(peer.moduleReadys.listProfile, false)
    listFails = true
    await handler.onFeatureChanged(peer, { list: {}, listProfile: {} })
    assert.equal(peer.moduleReadys.listProfile, false)
    assert.deepEqual(calls.splice(0), ['list'])
    listFails = false
    supported = { list: {} }
    await sync(peer)
    assert.deepEqual(calls.splice(0), ['list', 'finished'])
  } finally {
    modules.list = oldList
    modules.listProfile = oldProfile
    peer.close()
  }
})

test('legacy-only users do not acquire profile storage or new profile ID restrictions', async() => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('legacy')
  const peer = socket('legacy', 'old-version')
  peer.feature.listProfile = false
  module.registerEvent({ clients })
  try {
    await global.event_list.list_create('legacy', 0, [{ id: 'x'.repeat(257), name: 'Legacy ID', locationUpdateTime: null }])
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(peer.readyState, 1)
    assert.equal(fs.existsSync(path.join(user.dataManage.userDir, 'listProfiles.v1.json')), false)
  } finally {
    peer.close()
    module.unregisterEvent()
  }
})

test.describe('playlist profiles with the default configuration', () => {
  const configured = global.lx.config
  test.before(() => { global.lx.config = { ...defaultConfig, users: configured.users } })
  test.after(() => { global.lx.config = configured })

  test('advertises everything but profiles and ignores a client enabling profiles', async t => {
    const { modules, sync } = require('../src/server/sync')
    const list = modules.list
    modules.list = { ...list, sync: async(socket: LX.Socket) => { socket.moduleReadys.list = true } }
    t.after(() => { modules.list = list })
    const peer = socket('alice', 'default-negotiation')
    t.after(() => peer.close())
    peer.moduleReadys.list = false
    peer.feature.listProfile = false
    let profileReads = 0
    peer.remoteQueueListProfile.profile_sync_get = async() => {
      profileReads++
      return peer.read()
    }
    let advertised: LX.Sync.SupportedFeatures | undefined
    let finished = false
    peer.remote = {
      getEnabledFeatures: async(_type: string, versions: LX.Sync.SupportedFeatures) => {
        advertised = versions
        return { list: { skipSnapshot: true }, listProfile: {} }
      },
      finished: async() => { finished = true },
    }
    await sync(peer)
    assert.deepEqual(advertised, { list: 1, dislike: 1, party: 1, listeningTime: 1 })
    assert.equal(peer.moduleReadys.list, true)
    assert.equal(profileReads, 0)
    assert.equal(peer.feature.listProfile, false)
    assert.equal(peer.moduleReadys.listProfile, false)
    assert.equal(finished, true)
  })

  test('ignores profile capability changes and still applies list capability changes', async t => {
    const handler = require('../src/server/sync/handler').default
    const peer = socket('alice', 'default-changes')
    t.after(() => peer.close())
    peer.feature.listProfile = false
    await handler.onFeatureChanged(peer, { listProfile: {} })
    assert.equal(peer.feature.listProfile, false)
    assert.equal(peer.moduleReadys.listProfile, false)
    await handler.onFeatureChanged(peer, { list: false, listProfile: {} })
    assert.equal(peer.moduleReadys.list, false)
    assert.equal(peer.feature.list, false)
    assert.equal(peer.feature.listProfile, false)
  })

  test('resolves profile requests without work even when the socket reports both modules ready', async t => {
    const { handler } = require('../src/modules/listProfile')
    const peer = socket('alice', 'default-request')
    t.after(() => peer.close())
    peer.moduleReadys.listProfile = true
    let profileReads = 0
    peer.remoteQueueListProfile.profile_sync_get = async() => {
      profileReads++
      return peer.read()
    }
    await handler.profile_sync_request(peer)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(profileReads, 0)
  })

  test('does not register profile listeners for list membership changes', t => {
    const module = require('../src/modules/listProfile')
    t.after(() => module.unregisterEvent())
    const events = ['list_create', 'list_remove', 'list_data_overwrite']
    const counts = () => events.map(event => global.event_list.listenerCount(event))
    const before = counts()
    module.registerEvent({ clients })
    assert.deepEqual(counts(), before)
  })
})

test('negotiation and feature changes finish other modules after a profile failure', async t => {
  const { modules } = require('../src/modules')
  const { sync } = require('../src/server/sync/sync')
  const handler = require('../src/server/sync/handler').default
  for (const name of ['list', 'listProfile', 'dislike', 'party']) {
    const original = modules[name]
    modules[name] = { ...original, sync: async(peer: any) => {
      if (name == 'listProfile') throw new Error('profile unavailable')
      peer.moduleReadys[name] = true
    } }
    t.after(() => { modules[name] = original })
  }
  const features = { list: {}, listProfile: {}, dislike: {}, party: {} }
  for (const initial of [true, false]) {
    const peer = socket('alice', 'isolated')
    peer.remote = { getEnabledFeatures: async() => features, finished: async() => {} }
    if (initial) await sync(peer)
    else await handler.onFeatureChanged(peer, features)
    assert.deepEqual(peer.moduleReadys, { list: true, listProfile: false, dislike: true, party: true })
    assert.equal(peer.readyState, 1)
    await modules.listProfile.handler.profile_sync_request(peer)
    peer.close()
  }
})

test('repeated external notifications coalesce and do not exhaust convergence retries', async() => {
  const module = require('../src/modules/listProfile')
  const peer = socket('bob', 'busy')
  await module.sync(peer)
  let reads = 0
  peer.remoteQueueListProfile.profile_sync_get = async() => {
    if (++reads <= 35) {
      for (let n = 0; n < 5; n++) module.notifyListChanged(peer)
    }
    return peer.read()
  }
  await module.handler.profile_sync_request(peer)
  await settle(async() => reads >= 36 || peer.readyState != 1 || !peer.moduleReadys.listProfile)
  assert.equal(reads, 36)
  assert.equal(peer.moduleReadys.listProfile, true)
  assert.equal(peer.readyState, 1)
  peer.close()
})

test('consecutive peer divergences pause only that connection until reconnect', async() => {
  const module = require('../src/modules/listProfile')
  const peer = socket('bob', 'divergent')
  let applies = 0
  peer.remoteQueueListProfile.profile_sync_apply = async() => snap('unconfirmed ' + ++applies)
  await module.sync(peer)
  assert.equal(applies, 21)
  await module.handler.profile_sync_request(peer)
  await module.sync(peer)
  assert.equal(applies, 21)
  assert.equal(peer.moduleReadys.listProfile, false)
  assert.equal(peer.readyState, 1)
  peer.close()
})

test('a list conflict choice survives a disconnect before the first profile confirmation', async() => {
  const module = require('../src/modules/listProfile')
  const list = require('../src/modules/list/sync/sync')
  const user = await initialize('bob')
  const peer = socket('bob', 'interrupted')
  const ids = ['default', 'love', 'one']
  await user.profileStore.apply(await user.profileStore.getSnapshot(ids), snap('server choice'), ids)
  const data = await user.listManage.getListData()
  peer.remoteQueueList = {
    list_sync_get_list_data: async() => data,
    list_sync_get_sync_mode: async() => 'overwrite_local_remote_full',
    list_sync_finished: async() => {},
  }
  await list.sync(peer)
  peer.close()
  const file = path.join(user.dataManage.userDir, 'listProfiles.v1.json')
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved().pendingModes?.interrupted, 'overwrite_remote_local_full')
  const replacement = socket('bob', 'interrupted')
  replacement.edit('client choice')
  replacement.remoteQueueList = {
    list_sync_get_md5: async() => user.listManage.getCurrentListInfoKey(),
    list_sync_finished: async() => {},
  }
  await list.sync(replacement)
  assert.equal(replacement.profileSyncMode, undefined)
  await module.sync(replacement)
  assert.equal(replacement.read().profiles.one.description, 'client choice')
  assert.equal(saved().clients.interrupted.mode, 'merge_remote_local')
  assert.equal(saved().pendingModes?.interrupted, undefined)
  replacement.close()
})

test('the profile read waits for all earlier list calls to settle without hashing the library', async() => {
  const module = require('../src/modules/listProfile')
  const { trackListQueue } = require('../src/modules/list/sync/queue')
  const peer = socket('bob', 'barrier')
  let release!: () => void
  let reject!: (error: Error) => void
  let reads = 0
  let hashes = 0
  peer.remoteQueueList = trackListQueue(peer, {
    list_sync_finished: () => new Promise<void>(resolve => { release = resolve }),
    onListSyncAction: () => new Promise<void>((_resolve, fail) => { reject = fail }),
    list_sync_get_md5: async() => {
      hashes++
      return ''
    },
  })
  const first = peer.remoteQueueList.list_sync_finished()
  const second = peer.remoteQueueList.onListSyncAction().catch(() => {})
  peer.remoteQueueListProfile.profile_sync_get = async() => {
    reads++
    return peer.read()
  }
  const pending = module.sync(peer)
  reject(new Error('list action failed'))
  await second
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 0)
  const later = peer.remoteQueueList.onListSyncAction().catch(() => {})
  release()
  await first
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 0)
  reject(new Error('later list call finished'))
  await Promise.all([later, pending])
  assert.ok(reads > 0)
  assert.equal(hashes, 0)
  peer.close()
})

test('late acknowledgement from a replaced socket cannot regress the new baseline', async() => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('bob')
  const store = user.profileStore
  const previous = store.acknowledge.bind(store)
  let release!: () => void
  let enter!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { enter = resolve })
  const old = socket('bob', 'duplicate')
  const replacement = socket('bob', 'duplicate')
  await module.sync(old)
  let completed!: () => void
  const lateAcknowledgement = new Promise<void>(resolve => { completed = resolve })
  let first = true
  store.acknowledge = async(...args: any[]) => {
    if (!first) return previous(...args)
    first = false
    enter()
    await blocked
    try { return await previous(...args) } finally { completed() }
  }
  try {
    old.edit('old connection')
    await module.handler.profile_sync_request(old)
    await started
    replacement.profileSyncMode = 'merge_remote_local'
    replacement.edit('replacement')
    await module.sync(replacement)
    release()
    await lateAcknowledgement
    assert.equal(old.readyState, 1)
    assert.equal((await store.getShared('duplicate')).snapshot.profiles.one.description, 'replacement')
  } finally {
    release()
    store.acknowledge = previous
    old.close()
    replacement.close()
  }
})

test('connecting removes baselines and pending choices of unpaired IDs', async() => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('bob')
  const file = path.join(user.dataManage.userDir, 'listProfiles.v1.json')
  await user.profileStore.acknowledge('retired', snap('old'), 'merge_remote_local')
  await user.profileStore.setPendingMode('retired', 'overwrite_remote_local')
  const peer = socket('bob', 'paired')
  await module.sync(peer)
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(disk.clients.retired, undefined)
  assert.equal(disk.pendingModes?.retired, undefined)
  assert.ok(disk.clients.paired)
  peer.close()
})

test('only membership actions schedule profiles for the sender and recipient', async t => {
  const module = require('../src/modules/listProfile')
  const list = require('../src/modules/list/sync/handler').default
  const sender = socket('alice', 'actions')
  const recipient = socket('alice', 'observer')
  sender.broadcast = (fn: (peer: any) => void) => fn(recipient)
  recipient.remoteQueueList.onListSyncAction = async() => {}
  const notified: string[] = []
  t.mock.method(module, 'notifyListChanged', (peer: any) => { notified.push(peer.keyInfo.clientId) })
  const info = { id: 'new', name: 'New', locationUpdateTime: null }
  const music = { id: 'track', source: 'kw', name: 'Track' }
  const actions = [
    ['list_create', { position: 0, listInfos: [info] }, true],
    ['list_update', [{ ...info, name: 'Renamed' }]],
    ['list_update_position', { position: 0, ids: ['new'] }],
    ['list_music_add', { id: 'new', musicInfos: [music], addMusicLocationType: 'top' }],
    ['list_music_update', []],
    ['list_music_update_position', { listId: 'new', position: 0, ids: ['track'] }],
    ['list_music_move', { fromId: 'new', toId: 'love', musicInfos: [music], addMusicLocationType: 'top' }],
    ['list_music_remove', { listId: 'love', ids: ['track'] }],
    ['list_music_overwrite', { listId: 'new', musicInfos: [] }],
    ['list_music_clear', ['new']],
    ['list_remove', ['new'], true],
    ['list_data_overwrite', await getUserSpace('alice').listManage.getListData(), true],
  ]
  try {
    for (const [action, data, triggers] of actions) {
      await list.onListSyncAction(sender, { action, data })
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(notified.splice(0), triggers ? ['actions', 'observer'] : [], String(action))
    }
  } finally {
    sender.close()
    recipient.close()
  }
})

test('a corrupt store recovers in the first exchange, which skips invalid server IDs', async t => {
  const name = 'recovery'
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath)
  global.lx.config.users.push({ name, password: 'pw', dataPath })
  fs.writeFileSync(path.join(dataPath, 'listProfiles.v1.json'), 'broken')
  const user = await initialize(name)
  for (const id of ['constructor', 'x'.repeat(257)]) await user.listManage.listDataManage.userListCreate({ id, name: 'Legacy', position: 1 })
  const log = require('../src/utils/log4js').syncLog
  const warnings = t.mock.method(log, 'warn', () => {})
  const errors = t.mock.method(log, 'error', () => {})
  const peer = socket(name, 'phone')
  await require('../src/modules/listProfile').sync(peer)
  assert.equal(peer.moduleReadys.listProfile, true)
  assert.equal(warnings.mock.callCount(), 1)
  assert.equal(errors.mock.callCount(), 1)
  const shared = await user.profileStore.getShared('phone')
  assert.deepEqual(shared.snapshot.listIds, ['default', 'love', 'one'])
  assert.equal(shared.snapshot.profiles.one.description, 'base')
  peer.close()
})

test('membership write failure pauses its source and preserves the other connection', async t => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('bob')
  const first = socket('bob', 'membership-fails')
  const second = socket('bob', 'membership-ok')
  await module.sync(first)
  await module.sync(second)
  module.registerEvent({ clients })
  try {
    t.mock.method(user.profileStore, 'reconcile', async() => { throw new Error('read-only volume') })
    await global.event_list.list_remove('bob', ['old'], true, first)
    await settle(async() => first.moduleReadys.listProfile === false)
    assert.equal(second.moduleReadys.listProfile, true)
    assert.equal(first.readyState, 1)
    assert.equal(second.readyState, 1)
    await module.handler.profile_sync_request(first)
  } finally {
    first.close()
    second.close()
    module.unregisterEvent()
  }
})

test('a full deletion filter keeps an ambiguous new profile on its source until the list arrives', async() => {
  const name = 'collision'
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath)
  global.lx.config.users.push({ name, password: 'pw', dataPath })
  const file = path.join(dataPath, 'listProfiles.v1.json')
  fs.writeFileSync(file, JSON.stringify({
    version: 1, clients: {}, deletedIds: [], deletionFilter: Buffer.alloc(8192, 255).toString('base64'),
    snapshot: { version: 1, listIds: ['one'], profiles: { known: { group: 'external' } } },
  }))
  const user = await initialize(name)
  const peer = socket(name, 'source')
  let remote = { ...snap('base'), profiles: { future: { description: 'early metadata' } } }
  peer.remoteQueueListProfile.profile_sync_get = async() => remote
  peer.remoteQueueListProfile.profile_sync_apply = async(base: any, next: any) => remote = protocol.rebaseSnapshot(remote, next, base)
  const module = require('../src/modules/listProfile')
  await module.sync(peer)
  const shared = (await user.profileStore.getShared('source')).snapshot
  assert.deepEqual(shared.profiles.known, { group: 'external' })
  assert.equal(shared.profiles.future, undefined)
  assert.equal(remote.profiles.future.description, 'early metadata')
  await user.listManage.listDataManage.userListCreate({ id: 'future', name: 'Arrived', position: 1 })
  remote.listIds.push('future')
  await module.handler.profile_sync_request(peer)
  await settle(async() => (await user.profileStore.getShared('source')).snapshot.profiles.future?.description == 'early metadata')
  peer.close()
})

test('an edit returned during the first apply participates in the next three-way merge', async() => {
  const user = await initialize('bob')
  const peer = socket('bob', 'concurrent-edit')
  const apply = peer.remoteQueueListProfile.profile_sync_apply
  let first = true
  peer.remoteQueueListProfile.profile_sync_apply = async(base: any, next: any) => {
    if (!first) return apply(base, next)
    first = false
    peer.edit('edit while applying')
    return peer.read()
  }
  await require('../src/modules/listProfile').sync(peer)
  assert.equal((await user.profileStore.getShared('concurrent-edit')).snapshot.profiles.one.description, 'edit while applying')
  peer.close()
})

test('server changes during a converged apply schedule a fresh round without spending retries', async() => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('bob')
  const peer = socket('bob', 'busy-server')
  await module.sync(peer)
  let count = 0
  const apply = peer.remoteQueueListProfile.profile_sync_apply
  peer.remoteQueueListProfile.profile_sync_apply = async(base: any, next: any) => {
    if (++count <= 30) await user.profileStore.apply(next, snap('other device ' + count), next.listIds)
    return apply(base, next)
  }
  await module.handler.profile_sync_request(peer)
  await settle(async() => count >= 31 || !peer.moduleReadys.listProfile)
  assert.equal(count, 31)
  assert.equal(peer.moduleReadys.listProfile, true)
  peer.close()
})

test('oversized metadata and a failed atomic write pause once and subsequent requests resolve', async t => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('bob')
  const log = require('../src/utils/log4js').syncLog
  const warn = t.mock.method(log, 'warn', () => {})
  const file = path.join(user.dataManage.userDir, 'listProfiles.v1.json')
  for (const failure of ['size', 'disk']) {
    const peer = socket('bob', failure)
    await module.sync(peer)
    const base = await user.profileStore.getShared(failure)
    if (failure == 'size') {
      peer.remoteQueueListProfile.profile_sync_get = async() => ({ ...peer.read(), extra: 'x'.repeat(8 * 1024 * 1024) })
    } else {
      fs.renameSync(file, file + '.saved')
      fs.mkdirSync(file)
      peer.edit('cannot write')
    }
    try {
      await module.handler.profile_sync_request(peer)
      await settle(async() => !peer.moduleReadys.listProfile)
      for (let i = 0; i < 3; i++) await module.handler.profile_sync_request(peer)
      assert.equal(peer.readyState, 1)
      assert.deepEqual(await user.profileStore.getShared(failure), base)
      const warning = warn.mock.calls.at(-1)!.arguments.join(' ')
      assert.match(warning, /bob/)
      assert.ok(warning.includes(failure))
    } finally {
      if (failure == 'disk') {
        fs.rmdirSync(file)
        fs.renameSync(file + '.saved', file)
      }
      peer.close()
    }
  }
  assert.equal(warn.mock.callCount(), 2)
})

test('the current choice overrides the shared direction, which overrides a pending choice', async() => {
  const module = require('../src/modules/listProfile')
  const user = await initialize('bob')
  const peer = socket('bob', 'priority')
  const ids = ['default', 'love', 'one']
  const store = user.profileStore
  const restoreConflict = async() => {
    await store.acknowledge('priority', snap('common'), 'merge_local_remote')
    await store.setPendingMode('priority', 'merge_remote_local')
    await store.apply(await store.getSnapshot(ids), snap('server'), ids)
    peer.edit('client')
  }
  await restoreConflict()
  await module.sync(peer)
  assert.equal(peer.read().profiles.one.description, 'server')
  await restoreConflict()
  peer.profileSyncMode = 'merge_remote_local'
  await module.sync(peer)
  assert.equal(peer.read().profiles.one.description, 'client')
  peer.close()
})

test('old account lists cannot re-enter through stored snapshots, reconnect, profiles or live broadcast', async() => {
  const list = require('../src/modules/list/sync/sync')
  const handler = require('../src/modules/list/sync/handler').default
  const user = await initialize('alice')
  const legacy = socket('alice', 'legacy-accounts')
  const mobile = socket('alice', 'ordinary-only')
  const cacheId = 'platform:qq_music:12:collected:23'
  const ordinary = { id: 'wy_import', name: 'Manual import', locationUpdateTime: null, source: 'wy', sourceListId: '42' }
  const cache = { ...ordinary, id: cacheId }
  const data = await user.listManage.getListData()
  const raw = { ...data, userList: [...data.userList, { ...cache, list: [] }] }
  const history = user.listManage.snapshotDataManage
  const key = require('../src/utils').toMD5(JSON.stringify(raw))
  await history.saveSnapshot(key, JSON.stringify(raw))
  history.snapshotInfo.list.push(key)
  await history.updateDeviceSnapshotKey(legacy.keyInfo.clientId, key)
  assert.deepEqual(await history.getSnapshot(key), data)
  assert.ok(JSON.parse(fs.readFileSync(path.join(history.snapshotDir, 'snapshot_' + key), 'utf8')).userList.some((item: any) => item.id == cacheId))
  const broadcasts: any[] = []
  mobile.remoteQueueList.onListSyncAction = async(message: any) => { broadcasts.push(message) }
  legacy.remoteQueueList = {
    list_sync_get_md5: async() => key,
    list_sync_get_list_data: async() => raw,
    list_sync_finished: async() => {},
    list_sync_set_list_data: async() => assert.fail('legacy client must keep its platform cache'),
    onListSyncAction: async(message: any) => { assert.ok(!JSON.stringify(message).includes('platform:')) },
  }
  try {
    await list.sync(legacy)
    assert.deepEqual(JSON.parse(JSON.stringify(await user.listManage.getListData())), data)
    assert.deepEqual(broadcasts, [], 'platform-only differences must not trigger a full overwrite')
    await handler.onListSyncAction(legacy, { action: 'list_music_overwrite', data: { listId: cacheId, musicInfos: [] } })
    await handler.onListSyncAction(legacy, { action: 'list_remove', data: [cacheId] })
    assert.equal(broadcasts.length, 0)
    await handler.onListSyncAction(legacy, { action: 'list_create', data: { position: 0, listInfos: [ordinary, cache] } })
    assert.deepEqual(broadcasts, [{ action: 'list_create', data: { position: 0, listInfos: [ordinary] } }])
    assert.deepEqual((await user.listManage.getListData()).userList.map((item: any) => item.id), [ordinary.id, 'one'])
    const stored = await user.profileStore.getSnapshot(['love', 'default', 'one', ordinary.id, cacheId])
    assert.ok(!stored.listIds.includes(cacheId))
    const result = await user.profileStore.apply(stored, { ...stored, profiles: { [cacheId]: { description: 'legacy' } } }, stored.listIds)
    assert.ok(!Object.hasOwn(result.profiles, cacheId))
  } finally {
    legacy.close()
    mobile.close()
  }
})
