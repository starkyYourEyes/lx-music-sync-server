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
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const snap = (description: string) => protocol.normalizeSnapshot({ version: 1, listIds: ['default', 'love', 'one'], profiles: { one: { description } } })
const clients = new Set<any>()
const socket = (name: string, id: string) => {
  let remote = snap('base')
  const closers: Array<() => void> = []
  const value: any = {
    readyState: 1, feature: { list: {}, listProfile: {} }, moduleReadys: { list: true, listProfile: false },
    userInfo: { name }, keyInfo: { clientId: id },
    onClose: (fn: () => void) => { closers.push(fn) },
    close() { this.readyState = 3; closers.forEach(fn => fn()) },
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
  clients.add(value)
  return value
}
const initialize = async(name: string) => {
  const user = getUserSpace(name)
  await user.listManage.getListData()
  await user.listManage.listDataManage.listDataOverwrite({ defaultList: [], loveList: [], userList: [{ id: 'one', name: 'One', locationUpdateTime: null, list: [] }] })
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
  const apply = peer.remoteQueueListProfile.profile_sync_apply
  peer.remoteQueueListProfile.profile_sync_apply = async() => { throw new Error('disk full') }
  await assert.rejects(module.sync(peer), /disk full/)
  assert.deepEqual(await user.profileStore.getShared('failed-ack'), previous)
  assert.equal(peer.moduleReadys.listProfile, false)
  peer.remoteQueueListProfile.profile_sync_apply = apply
  await module.sync(peer)
  assert.equal(peer.read().profiles.one.description, 'offline edit')
  peer.close()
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
  await assert.rejects(pending, /disabled|enabled|cancel|ready/i)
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
    assert.deepEqual(versions, { list: 1, listProfile: 1, dislike: 1, party: 1 })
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

  test('advertises list, dislike and party and ignores a client enabling profiles', async t => {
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
    assert.deepEqual(advertised, { list: 1, dislike: 1, party: 1 })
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

  test('rejects profile requests even when the socket reports both modules ready', async t => {
    const { handler } = require('../src/modules/listProfile')
    const peer = socket('alice', 'default-request')
    t.after(() => peer.close())
    peer.moduleReadys.listProfile = true
    let listReads = 0
    peer.remoteQueueList.list_sync_get_md5 = async() => {
      listReads++
      return ''
    }
    await assert.rejects(handler.profile_sync_request(peer), /disabled|not enabled/i)
    assert.equal(listReads, 0)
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
