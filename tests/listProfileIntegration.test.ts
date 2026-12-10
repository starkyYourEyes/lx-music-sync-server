// @ts-nocheck -- Cross-project runtime harness includes desktop and React Native globals.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

const desktop = path.resolve(process.env.LX_DESKTOP_PROJECT ?? path.join(__dirname, '../../lx-music-desktop'))
const mobile = path.resolve(process.env.LX_MOBILE_PROJECT ?? path.join(__dirname, '../../lx-music-mobile'))
if (!fs.existsSync(path.join(desktop, 'scripts/test-utils/load-ts-module.js')) || !fs.existsSync(path.join(mobile, 'src/plugins/sync/client/modules/listProfile/index.ts'))) {
  test('desktop/mobile integration requires peer checkouts', { skip: true }, () => {})
} else {
const load = require(path.join(desktop, 'scripts/test-utils/load-ts-module'))
const clone = value => JSON.parse(JSON.stringify(value))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-cross-profile-'))
global.lx = { logPath: path.join(root, 'logs'), dataPath: root, userPath: path.join(root, 'users'), config: { serverName: 'test', 'proxy.enabled': false, 'proxy.header': 'x-real-ip', maxSnapshotNum: 10, 'list.addMusicLocationType': 'top', 'listProfile.enabled': true, users: [] }, event_list: new EventEmitter() }
global.state_event = new EventEmitter()
fs.mkdirSync(global.lx.userPath, { recursive: true })
const { getUserSpace, getUserDirname, releaseUserSpace } = require('../src/user')
require('../src/event').createModuleEvent()
const server = require('../src/modules/listProfile')
const listHandler = require('../src/modules/list/sync/handler').default
const { createMsg2call } = require('message2call')
const { createSyncRpc } = require(path.join(desktop, 'src/common/utils/syncRpc'))
const sync = require(path.join(desktop, 'src/common/utils/listProfileSync'))
const { mergeMetadataUpdate } = require(path.join(desktop, 'src/common/utils/playlistMetadataMerge'))
const settle = async check => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Real client/server profile exchange did not converge')
}

test('real desktop and mobile clients exchange through server, list:1 and persistent restart', async() => {
  const name = 'integration'
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath, { recursive: true })
  global.lx.config.users.push({ name, password: 'pw', dataPath })
  let user = getUserSpace(name)
  await user.listManage.getListData()
  await user.listManage.listDataManage.listDataOverwrite({ defaultList: [], loveList: [], userList: [{ id: 'one', name: 'One', locationUpdateTime: null, list: [] }] })
  const desktopLists = [{ id: 'one', name: 'One' }]
  const mobileLists = { userList: clone(desktopLists) }
  let metadata = { one: { updateTime: 0, isAutoUpdate: false, profile: { description: 'desktop initial', group: 'mine', managed: true, provider: 'netease', kind: 'created', accountKey: 'desktop secret' } } }
  let mobileDisk = { profiles: { one: { coverUrl: 'https://example.com/cover' }, unknown: { description: 'arrived before list' } }, collapsed: {} }
  global.lx.worker = { dbService: {
    getPlaylistMetadata: async() => clone(metadata),
    getAllUserList: async() => clone(desktopLists),
    applyPlaylistMetadata: async command => { metadata[command.playlistId] = mergeMetadataUpdate(metadata[command.playlistId], command.value, command.base); return clone(metadata) },
  } }
  const profileEvent = load(path.join(desktop, 'src/main/modules/sync/listProfileEvent.ts'), {
    '@common/utils/listProfileSync': sync,
    '@common/utils/listProfile': require(path.join(desktop, 'src/common/utils/listProfile')),
    '@common/ipcNames': { WIN_MAIN_RENDERER_EVENT_NAME: { storage_playlist_metadata_changed: 'changed' } },
    '@main/modules/winMain/main': { sendEvent() {} },
  })
  const desktopModule = load(path.join(desktop, 'src/main/modules/sync/client/modules/listProfile/index.ts'), {
    '@main/modules/sync/listProfileEvent': profileEvent,
    '@common/constants_sync': { SYNC_CLOSE_CODE: { failed: 4000 } },
  })
  const phoneData = load(path.join(mobile, 'src/core/listProfile/index.ts'), {
    '@/utils/atomicSnapshot': { createAtomicSnapshot: () => ({ read: async() => clone(mobileDisk), write: async next => { mobileDisk = clone(next) } }) },
  })
  const phoneModule = load(path.join(mobile, 'src/plugins/sync/client/modules/listProfile/index.ts'), {
    '@/core/listProfile': phoneData,
    '@/core/listProfile/sync': require(path.join(mobile, 'src/core/listProfile/sync')),
    '@/store/list/state': mobileLists,
    '@/plugins/sync/constants': { SYNC_CLOSE_CODE: { failed: 4000 } },
  })
  const clients = new Set()
  const links = []
  let beforePhoneApply
  server.registerEvent({ clients })
  const applyList = (lists, { action, data }) => {
    if (action == 'list_create') lists.splice(data.position, 0, ...clone(data.listInfos))
    if (action == 'list_remove') for (let i = lists.length - 1; i >= 0; i--) { if (data.includes(lists[i].id)) lists.splice(i, 1) }
    if (action == 'list_update') for (const value of data) Object.assign(lists.find(item => item.id == value.id), value)
    if (action == 'list_update_position') {
      const moving = lists.filter(item => data.ids.includes(item.id))
      for (let i = lists.length - 1; i >= 0; i--) { if (data.ids.includes(lists[i].id)) lists.splice(i, 1) }
      lists.splice(data.position, 0, ...moving)
    }
  }
  const connect = async(id, module, lists, modern) => {
    const closers = []
    const peerClosers = []
    const socket = { readyState: 1, feature: { list: {}, listProfile: {} }, moduleReadys: { list: true, listProfile: false }, userInfo: { name }, keyInfo: { clientId: id }, onClose: fn => closers.push(fn), close() { this.readyState = 3; closers.forEach(fn => fn()) }, broadcast: fn => clients.forEach(fn) }
    const peer = { moduleReadys: { list: true, listProfile: false }, onClose: fn => peerClosers.push(fn), close() { this.moduleReadys.listProfile = false } }
    let peerRpc
    const serverRpc = createMsg2call({ funcsObj: { ...server.handler, ...listHandler }, timeout: 3000, onCallBeforeParams: args => [socket, ...args], sendMessage: value => { void peerRpc.message(clone(value)) } })
    const options = { funcsObj: { ...module.handler, async profile_sync_apply(...args) {
      if (id == 'phone' && beforePhoneApply) { const hook = beforePhoneApply; beforePhoneApply = undefined; await hook() }
      return module.handler.profile_sync_apply(...args)
    }, list_sync_get_md5: async() => '', onListSyncAction: async(_peer, action) => { applyList(lists, action) } }, timeout: 3000, onCallBeforeParams: args => [peer, ...args], sendMessage: value => { void serverRpc.message(clone(value)) } }
    peerRpc = modern ? createSyncRpc({ ...options, wireProtocol: 'legacy' }) : createMsg2call(options)
    socket.remoteQueueListProfile = serverRpc.createQueueRemote('listProfile')
    socket.remoteQueueList = require('../src/modules/list/sync/queue').trackListQueue(socket, serverRpc.createQueueRemote('list'))
    peer.remoteQueueListProfile = peerRpc.createQueueRemote('listProfile')
    const link = { socket, peer, async action(action) { applyList(lists, action); await peerRpc.createQueueRemote('list').onListSyncAction(action) }, async close() { socket.close(); peer.moduleReadys.listProfile = false; peerClosers.forEach(fn => fn()); clients.delete(socket); await new Promise(resolve => setTimeout(resolve, 30)); serverRpc.destroy(); peerRpc.destroy() } }
    user.dataManage.saveClientKeyInfo({ clientId: id, deviceName: id })
    clients.add(socket)
    links.push(link)
    await server.sync(socket)
    return link
  }
  try {
    let desk = await connect('desktop', desktopModule, desktopLists, true)
    let phone = await connect('phone', phoneModule, mobileLists.userList, false)
    await settle(() => metadata.one.profile.coverUrl == 'https://example.com/cover')
    assert.deepEqual((await phoneData.getListProfiles()).one, { description: 'desktop initial', group: 'mine', coverUrl: 'https://example.com/cover' })
    assert.equal(metadata.one.profile.accountKey, 'desktop secret')
    assert.equal((await user.profileStore.getSnapshot(['default', 'love', 'one'])).profiles.one.accountKey, undefined)
    assert.equal(metadata.unknown.profile.description, 'arrived before list')
    await phoneData.applyListProfiles({ ...(await phoneData.getListProfiles()), one: { description: 'phone online', group: 'mine', coverUrl: '' } })
    await settle(() => metadata.one.profile.description == 'phone online' && metadata.one.profile.coverUrl === '')
    metadata.one.profile.description = ''
    profileEvent.notifyPlaylistMetadataChanged(metadata)
    await settle(async() => (await phoneData.getListProfiles()).one.description === '')
    await desk.close(); await phone.close()
    metadata.one.profile.group = 'external'
    await phoneData.applyListProfiles({ ...(await phoneData.getListProfiles()), one: { ...(await phoneData.getListProfiles()).one, description: 'phone offline' } })
    desk = await connect('desktop', desktopModule, desktopLists, true)
    phone = await connect('phone', phoneModule, mobileLists.userList, false)
    await settle(() => metadata.one.profile.description == 'phone offline')
    assert.deepEqual((await phoneData.getListProfiles()).one, { description: 'phone offline', group: 'external', coverUrl: '' })
    let entered
    let release
    const started = new Promise(resolve => { entered = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    beforePhoneApply = async() => { entered(); await blocked }
    metadata.one.profile.coverUrl = 'https://example.com/new-cover'
    profileEvent.notifyPlaylistMetadataChanged(metadata)
    await started
    try {
      await phoneData.applyListProfiles({ ...(await phoneData.getListProfiles()), one: { ...(await phoneData.getListProfiles()).one, description: 'edited during apply' } })
    } finally { release() }
    await settle(() => metadata.one.profile.description == 'edited during apply')
    assert.deepEqual((await phoneData.getListProfiles()).one, { description: 'edited during apply', group: 'external', coverUrl: 'https://example.com/new-cover' })
    await desk.action({ action: 'list_create', data: { position: 0, listInfos: [{ id: 'two', name: 'Two', locationUpdateTime: null }] } })
    await settle(() => mobileLists.userList.some(item => item.id == 'two'))
    await desk.action({ action: 'list_update', data: [{ id: 'one', name: 'Renamed', locationUpdateTime: null }] })
    await desk.action({ action: 'list_update_position', data: { position: 0, ids: ['one'] } })
    await settle(() => mobileLists.userList[0].id == 'one' && mobileLists.userList[0].name == 'Renamed')
    assert.deepEqual((await user.listManage.getListData()).userList.map(item => [item.id, item.name]), [['one', 'Renamed'], ['two', 'Two']])
    await desk.action({ action: 'list_remove', data: ['one'] })
    await settle(async() => !(await phoneData.getListProfiles()).one && metadata.one.profile.description === undefined)
    assert.equal(metadata.one.profile.accountKey, 'desktop secret')
    await desk.close(); await phone.close()
    const saved = JSON.parse(fs.readFileSync(path.join(dataPath, 'listProfiles.v1.json'), 'utf8'))
    assert.equal(saved.snapshot.profiles.one, undefined)
    assert.equal(saved.snapshot.profiles.unknown.description, 'arrived before list')
    assert.equal(JSON.stringify(saved).includes('desktop secret'), false)
    // list:1 persists its index on a throttle; drain it before restart/cleanup.
    const listIndex = path.join(dataPath, 'list', 'snapshotInfo.json')
    const lastListKey = await user.listManage.getDeviceCurrentSnapshotKey('desktop')
    await settle(() => {
      try { return JSON.parse(fs.readFileSync(listIndex, 'utf8')).clients.desktop.snapshotKey == lastListKey } catch { return false }
    })
    releaseUserSpace(name, true)
    user = getUserSpace(name)
    const restarted = await user.profileStore.getSnapshot(['default', 'love', 'two'])
    assert.equal(restarted.profiles.one, undefined)
    assert.deepEqual(restarted.profiles.unknown, { description: 'arrived before list' })
    assert.ok(await user.profileStore.getShared('desktop'))
    assert.ok(await user.profileStore.getShared('phone'))
  } finally {
    for (const link of links) if (link.socket.readyState == 1) await link.close()
    desktopModule.unregisterEvent(); phoneModule.unregisterEvent(); server.unregisterEvent()
  }
})
test.after(() => fs.rmSync(root, { recursive: true, force: true }))

}
