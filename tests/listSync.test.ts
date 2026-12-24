import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import defaultConfig from '../src/defaultConfig'
import { SyncDevice, SyncServer } from './fixtures/syncDevices'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-list-sync-'))
global.lx = { logPath: path.join(root, 'logs'), dataPath: root, userPath: path.join(root, 'users'), config: { ...defaultConfig, users: [] } }
fs.mkdirSync(global.lx.userPath, { recursive: true })
const { getUserSpace, releaseUserSpace, getUserDirname } = require('../src/user') as typeof import('../src/user')
require('../src/event').createModuleEvent()
const modules = require('../src/modules') as typeof import('../src/modules')
const { sync } = require('../src/server/sync/sync') as typeof import('../src/server/sync/sync')
const log = console.log
test.before(() => { console.log = () => {} })
test.after(async() => {
  console.log = log
  // 延迟保存还没有写完
  await new Promise(resolve => setTimeout(resolve, 300))
  fs.rmSync(root, { recursive: true, force: true })
})

type ListData = LX.Sync.List.ListData
const song = (id: string) => ({ id, name: id, singer: '', source: 'kw', interval: null, meta: {} }) as unknown as LX.Music.MusicInfo
const songs = (...ids: string[]) => ids.map(song)
const list = (id: string, name: string, ...ids: string[]) => ({ id, name, source: undefined, sourceListId: undefined, locationUpdateTime: null, list: songs(...ids) })
const library = () => ({
  defaultList: songs('d1', 'd2'),
  loveList: songs('l1'),
  userList: [list('a', 'A', 'a1', 'a2'), list('b', 'B', 'b1'), list('c', 'C', 'c1')],
})
const edit = {
  add: (id: string, ...ids: string[]) => ({ action: 'list_music_add', data: { id, musicInfos: songs(...ids), addMusicLocationType: 'top' } }) as const,
  drop: (listId: string, ...ids: string[]) => ({ action: 'list_music_remove', data: { listId, ids } }) as const,
  sort: (listId: string, position: number, ...ids: string[]) => ({ action: 'list_music_update_position', data: { listId, position, ids } }) as const,
  replace: (listId: string, musicInfos: LX.Music.MusicInfo[]) => ({ action: 'list_music_overwrite', data: { listId, musicInfos } }) as const,
  // 手机端新建歌单时不带 source 和 sourceListId
  create: (id: string, name = id) => ({ action: 'list_create', data: { position: 0, listInfos: [{ id, name, locationUpdateTime: null }] } }) as const,
  rename: (id: string, name: string) => ({ action: 'list_update', data: [{ id, name } as LX.List.UserListInfo] }) as const,
  remove: (...ids: string[]) => ({ action: 'list_remove', data: ids }) as const,
  move: (position: number, ...ids: string[]) => ({ action: 'list_update_position', data: { position, ids } }) as const,
}
/** 只留下看得见的内容：歌曲、歌单的名字和顺序 */
const view = (data: ListData) => ({
  default: data.defaultList.map(song => song?.id),
  love: data.loveList.map(song => song?.id),
  ...Object.fromEntries(data.userList.map(list => [`${list.id} ${list.name}`, list.list.map(song => song?.id)])),
  order: data.userList.map(list => list.id),
})
const assertComplete = (infos: LX.List.UserListInfo[]) => {
  for (const info of infos) {
    for (const column of ['source', 'sourceListId', 'locationUpdateTime']) assert.ok(column in info, `${info.name} without ${column}`)
  }
}
const rules = (text: string) => text.split('\n').filter(rule => rule).sort()
const until = async(isDone: () => boolean) => {
  for (let tries = 0; !isDone(); tries++) {
    if (tries > 500) throw new Error('it did not happen')
    await new Promise(resolve => { setImmediate(resolve) })
  }
}

let userCount = 0
const createUser = () => {
  const name = `user${++userCount}`
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath, { recursive: true })
  global.lx.config.users.push({ name, password: 'pw', dataPath })
  const server = new SyncServer({ sync, callObj: modules.callObj })
  const user = {
    name,
    server,
    device: (id: string, lists?: Partial<ListData>) => new SyncDevice(server, name, id, lists),
    lists: async() => view(await getUserSpace(name).listManage.getListData()),
    rules: async() => rules(await getUserSpace(name).dislikeManage.getDislikeRules()),
    /** 服务端记录的这台设备手上的内容 */
    async base(device: SyncDevice) {
      const { snapshotDataManage } = getUserSpace(name).listManage
      const key = await snapshotDataManage.getDeviceCurrentSnapshotKey(device.id)
      const data = key && await snapshotDataManage.getSnapshot(key)
      return data ? view(data) : null
    },
    async baseRules(device: SyncDevice) {
      const { snapshotDataManage } = getUserSpace(name).dislikeManage
      const key = await snapshotDataManage.getDeviceCurrentSnapshotKey(device.id)
      return key ? rules(await snapshotDataManage.getSnapshot(key) ?? '') : null
    },
    /** 所有设备和服务端的内容一样，记录也和设备上的一样；全部重连以后还是这样 */
    async assertSame(devices: SyncDevice[], expected: Record<string, string[]>) {
      const check = async(when: string) => {
        const lists = await user.lists()
        for (const [name, ids] of Object.entries(expected)) assert.deepEqual(lists[name as keyof typeof lists], ids, `server ${when}: ${name}`)
        for (const device of devices) {
          assert.deepEqual(view(device.lists), lists, `${device.id} ${when}`)
          assert.deepEqual(await user.base(device), lists, `base of ${device.id} ${when}`)
        }
      }
      await server.settle()
      await check('after the sync')
      for (const device of devices) await device.reconnect()
      await check('after a reconnect')
    },
  }
  return user
}
/** 两台设备已经同步过，手机离线，并且离线时加了一首歌 */
const setup = async() => {
  const user = createUser()
  const pc = user.device('pc', library())
  const phone = user.device('phone')
  await pc.connect()
  await phone.connect()
  await user.server.settle()
  assert.deepEqual(view(phone.lists), view(pc.lists))
  phone.disconnect()
  return { user, server: user.server, pc, phone }
}
const editEverywhere = async(device: SyncDevice) => {
  await device.edit(edit.create('new', 'New'))
  await device.edit(edit.add('new', 'n1', 'n2'))
  await device.edit(edit.rename('b', 'B renamed'))
  await device.edit(edit.remove('c'))
  await device.edit(edit.add('love', 'l2'))
  await device.edit(edit.drop('a', 'a1'))
}
const edited = { order: ['new', 'a', 'b'], 'new New': ['n1', 'n2'], 'b B renamed': ['b1'], 'a A': ['a2'] }

test('edits made elsewhere while a returning device uploads its lists are kept', async() => {
  const { user, pc, phone } = await setup()
  await phone.edit(edit.add('love', 'offline'))
  phone.during('list_sync_get_list_data', async() => editEverywhere(pc))
  await phone.connect()
  await user.assertSame([pc, phone], { ...edited, love: ['offline', 'l2', 'l1'] })
})

for (const mode of ['merge_local_remote', 'merge_remote_local', 'overwrite_local_remote', 'overwrite_remote_local', 'overwrite_remote_local_full'] as const) {
  test(`edits made elsewhere while a new device is choosing "${mode}" and uploading its lists are kept`, async() => {
    const { user, pc } = await setup()
    const tablet = user.device('tablet', { loveList: songs('t1') })
    tablet.mode = mode
    tablet.during('list_sync_get_sync_mode', async() => {
      await pc.edit(edit.create('early', 'Early'))
      tablet.during('list_sync_get_list_data', async() => { await pc.edit(edit.create('late', 'Late')) })
    })
    await tablet.connect()
    await user.server.settle()
    const { order } = await user.lists()
    assert.deepEqual(order.filter(id => id == 'early' || id == 'late'), ['late', 'early'])
    await user.assertSame([pc, tablet], {})
  })
}

test('a list created elsewhere while an empty device is paired reaches it and survives its next connect', async() => {
  const { user, pc } = await setup()
  const tablet = user.device('tablet')
  tablet.during('list_sync_get_list_data', async() => editEverywhere(pc))
  await tablet.connect()
  await user.assertSame([pc, tablet], edited)
})

test('the first lists of a user are not lost when two devices are paired at the same time', async() => {
  const user = createUser()
  const pc = user.device('pc')
  const phone = user.device('phone', library())
  await pc.connect()
  phone.during('list_sync_get_list_data', async() => { await pc.edit(edit.create('new', 'New')) })
  await phone.connect()
  // 默认的方式是设备上的在前
  await user.assertSame([pc, phone], { order: ['a', 'b', 'c', 'new'], love: ['l1'] })
})

test('edits made elsewhere while a device that still uploads account lists is compared are kept', async() => {
  const { user, pc, phone } = await setup()
  phone.lists.userList.push(list('platform:netease:1:created:2', 'account list', 'p1'))
  phone.during('list_sync_get_list_data', async() => editEverywhere(pc))
  await phone.connect()
  await user.server.settle()
  const check = async() => {
    const lists = await user.lists()
    for (const [name, ids] of Object.entries(edited)) assert.deepEqual(lists[name as keyof typeof lists], ids, name)
    assert.deepEqual(view(pc.lists), lists)
    assert.ok(phone.lists.userList.some(list => list.id.startsWith('platform:')))
    assert.deepEqual(view({ ...phone.lists, userList: phone.lists.userList.filter(list => !list.id.startsWith('platform:')) }), lists)
    assert.deepEqual(await user.base(phone), lists)
  }
  await check()
  await phone.reconnect()
  await check()
})

for (const [name, request, isChanged] of [
  ['the merged lists are on their way to it', 'list_sync_set_list_data', true],
  ['it is told that the sync is finished', 'list_sync_finished', true],
  ['it is told that nothing has changed', 'list_sync_finished', false],
] as const) {
  test(`edits made elsewhere while ${name} are delivered afterwards`, async() => {
    const { user, pc, phone } = await setup()
    if (isChanged) await phone.edit(edit.add('love', 'offline'))
    phone.during(request, async() => editEverywhere(pc))
    await phone.connect()
    await user.server.settle()
    assert.deepEqual(view(phone.lists), view(pc.lists))
    // 再改一次，记录会前进到最新的一份
    await phone.edit(edit.add('default', 'd3'))
    await user.assertSame([pc, phone], { ...edited, love: isChanged ? ['l2', 'offline', 'l1'] : ['l2', 'l1'], default: ['d3', 'd1', 'd2'] })
  })
}

test('edits that a device missed because its sync failed are delivered at the next connect', async() => {
  const { user, pc, phone } = await setup()
  await phone.edit(edit.add('love', 'offline'))
  phone.during('list_sync_set_list_data', async() => {
    await editEverywhere(pc)
    throw new Error('disk full')
  })
  await phone.connect()
  await user.server.settle()
  assert.equal(phone.link?.ready.list, false)
  await phone.reconnect()
  await user.assertSame([pc, phone], { ...edited, love: ['l2', 'offline', 'l1'] })
})

test('the other devices get the merged lists before anything that is edited later', async() => {
  const { user, pc, phone } = await setup()
  const laptop = user.device('laptop')
  await laptop.connect()
  await phone.edit(edit.add('love', 'offline'))
  phone.during('list_sync_set_list_data', async() => {
    await pc.edit(edit.create('new', 'New'))
    await until(() => laptop.lists.userList.some(list => list.id == 'new'))
    await laptop.edit(edit.add('new', 'n1'))
  })
  await phone.connect()
  await user.server.settle()
  for (const device of [pc, laptop, phone]) assert.deepEqual(view(device.lists)['new New' as 'love'], ['n1'], device.id)
  await user.assertSame([pc, laptop, phone], { order: ['new', 'a', 'b', 'c'], love: ['offline', 'l1'] })
})

test('a device that does not answer does not keep a returning one from finishing its sync', async() => {
  const { user, pc, phone } = await setup()
  await phone.edit(edit.add('love', 'offline'))
  // 电脑还连着，只是没有回应，比如程序被挂起了
  pc.hold()
  void phone.connect()
  await until(() => phone.link!.socket.moduleReadys.list)
  await phone.edit(edit.add('love', 'later'))
  pc.release()
  await user.assertSame([pc, phone], { love: ['later', 'offline', 'l1'] })
})

test('the first edit of a device counts even if it arrives together with the reply that ends its sync', async() => {
  const { user, pc, phone } = await setup()
  phone.during('list_sync_finished', () => {
    phone.together = 2
    setImmediate(() => { void phone.edit(edit.add('love', 'first')) })
  })
  await phone.connect()
  await user.assertSame([pc, phone], { love: ['first', 'l1'] })
})

test('an edit sent by a device does not count as proof that it has received what is still on its way to it', async() => {
  const { user, server, pc, phone } = await setup()
  await phone.connect()
  await server.settle()
  phone.hold()
  await pc.edit(edit.add('love', 'x'))
  await pc.edit(edit.create('new', 'New'))
  await phone.edit(edit.add('love', 'y'))
  await server.settle()
  await phone.reconnect()
  await user.assertSame([pc, phone], { love: ['y', 'x', 'l1'], order: ['new', 'a', 'b', 'c'] })
})

test('an edit sent while the connection is being closed does not count as proof that the device has what it failed to take', async() => {
  const { user, server, pc, phone } = await setup()
  await phone.reconnect()
  phone.refuse('onListSyncAction')
  void pc.edit(edit.add('a', 'missed'))
  await until(() => phone.closeCode != null)
  assert.ok(phone.link, 'the phone does not know yet')
  await phone.edit(edit.add('love', 'own')).catch(() => {})
  await server.settle()
  assert.equal(phone.link, null)
  await phone.reconnect()
  await user.assertSame([pc, phone], { 'a A': ['missed', 'a1', 'a2'], love: ['own', 'l1'] })
})

test('an edit that is handled after its device has disconnected does not count as proof that it has what was edited since', async() => {
  const { user, pc, phone } = await setup()
  await phone.reconnect()
  const { socket } = phone.link!
  phone.disconnect()
  await pc.edit(edit.add('a', 'missed'))
  // 断开之前就到了，解压完才轮到它
  const own = edit.add('love', 'own')
  await phone.edit(own)
  await modules.callObj.onListSyncAction(socket, own)
  await phone.reconnect()
  await user.assertSame([pc, phone], { 'a A': ['missed', 'a1', 'a2'], love: ['own', 'l1'] })
})

test('edits that arrive together while the lists are read again do not count as received by both senders', async() => {
  const { user, server, pc, phone } = await setup()
  await phone.connect()
  await server.settle()
  await new Promise(resolve => setTimeout(resolve, 200))
  // 任何一台设备断开以后，用户数据都会释放，下次用到时重新读
  releaseUserSpace(user.name, true)
  pc.hold()
  await pc.edit(edit.add('love', 'x'))
  await phone.edit(edit.add('love', 'y'))
  await server.settle()
  assert.deepEqual((await user.lists()).love, ['y', 'x', 'l1'])
  assert.deepEqual((await user.base(pc))!.love, ['x', 'l1'])
  await pc.reconnect()
  await user.assertSame([pc, phone], { love: ['y', 'x', 'l1'] })
})

test('an edit that arrives while the lists are read again for a merge is kept', async() => {
  const { user, pc, phone } = await setup()
  await phone.edit(edit.add('love', 'offline'))
  await new Promise(resolve => setTimeout(resolve, 200))
  phone.during('list_sync_get_list_data', () => {
    releaseUserSpace(user.name, true)
    void pc.edit(edit.add('love', 'x'))
  })
  await phone.connect()
  await user.assertSame([pc, phone], { love: ['offline', 'x', 'l1'] })
})

test('moving something the server no longer has neither damages the lists nor disturbs the other devices', async() => {
  const { user, server, pc, phone } = await setup()
  await phone.connect()
  await server.settle()
  phone.hold()
  await pc.edit(edit.drop('a', 'a1'))
  await pc.edit(edit.remove('c'))
  // 手机还不知道它们已经删掉了
  const moves = [edit.sort('a', 1, 'a1'), edit.move(0, 'c'), edit.sort('love', 0, 'gone', 'l1'), edit.move(0, 'gone', 'b')]
  phone.lists.loveList.push(song('gone'))
  phone.lists.userList.push(list('gone', 'Gone'))
  for (const action of moves) await phone.edit(action)
  await server.settle()
  phone.release()
  await server.settle()
  assert.equal(phone.closeCode, null)
  assert.equal(pc.closeCode, null)
  assert.deepEqual(view(pc.lists), await user.lists())
  assert.deepEqual(await user.lists(), { default: ['d1', 'd2'], love: ['l1'], 'a A': ['a2'], 'b B': ['b1'], order: ['b', 'a'] })
  phone.lists.loveList = phone.lists.loveList.filter(song => song.id != 'gone')
  phone.lists.userList = phone.lists.userList.filter(list => list.id != 'gone')
  await user.assertSame([pc, phone], {})
})

test('empty entries left by older versions are dropped from snapshots, uploads and edits', async() => {
  const { user, server, pc, phone } = await setup()
  const damaged = library()
  damaged.loveList.push(null as any)
  damaged.userList[0].list.unshift(null as any)
  // 已经存进快照里的
  const { listManage } = getUserSpace(user.name)
  await global.event_list.list_data_overwrite(user.name, damaged, true)
  await listManage.updateDeviceSnapshotKey('phone', await listManage.createSnapshot())
  await new Promise(resolve => setTimeout(resolve, 200))
  pc.disconnect()
  releaseUserSpace(user.name, true)
  phone.lists = structuredClone(damaged)
  await phone.connect()
  await server.settle()
  assert.equal(phone.link?.ready.list, true)
  assert.deepEqual(view(phone.lists), view(library()))
  await pc.connect()
  // 设备上还留着的
  await phone.edit(edit.replace('love', [null as any, song('l3')]))
  await phone.edit({ action: 'list_music_add', data: { id: 'love', musicInfos: [null as any, song('l4')], addMusicLocationType: 'top' } })
  await phone.edit({ action: 'list_music_move', data: { fromId: 'a', toId: 'b', musicInfos: [null as any, song('a1')], addMusicLocationType: 'top' } })
  await phone.edit({ action: 'list_music_update', data: [{ id: 'a', musicInfo: null as any }, { id: 'a', musicInfo: song('a2') }] })
  await server.settle()
  assert.equal(phone.closeCode, null)
  assert.deepEqual(await user.lists(), { default: ['d1', 'd2'], love: ['l4', 'l3'], 'a A': ['a2'], 'b B': ['a1', 'b1'], 'c C': ['c1'], order: ['a', 'b', 'c'] })
  assert.deepEqual(view(pc.lists), await user.lists())
  assert.ok(view(phone.lists).love.includes(undefined as any))
  await phone.reconnect()
  await user.assertSame([pc, phone], {})
})

test('lists are always sent with every column the desktop saves', async() => {
  const { user, server, pc, phone } = await setup()
  await phone.connect()
  await phone.edit(edit.create('new', 'New'))
  await phone.edit(edit.rename('new', 'New name'))
  await server.settle()
  const infos = () => pc.calls.filter(call => call.name == 'onListSyncAction').flatMap(({ data: { action, data } }) => {
    return action == 'list_create' ? data.listInfos : action == 'list_update' ? data : []
  })
  assert.deepEqual(infos().map(info => info.name), ['New', 'New name'])
  // 还在同步平台歌单的设备收到的是逐条的修改
  pc.disconnect()
  await phone.edit(edit.create('second', 'Second'))
  await phone.edit(edit.rename('new', 'New'))
  await phone.edit(edit.move(0, 'c'))
  pc.lists.userList.push(list('platform:netease:1:created:2', 'account list', 'p1'))
  await pc.connect()
  await server.settle()
  assert.ok(infos().length > 3)
  assertComplete(infos())
  assert.deepEqual(view(phone.lists), await user.lists())
})

test('lists from a full sync have every column the desktop saves, also those saved by older versions', async() => {
  const { user, server, pc, phone } = await setup()
  assertComplete(phone.lists.userList)
  await phone.connect()
  pc.disconnect()
  await phone.edit(edit.create('new', 'New'))
  await pc.connect()
  await server.settle()
  assert.ok(pc.lists.userList.some(list => list.id == 'new'))
  assertComplete(pc.lists.userList)
  // 直接存进快照，和旧版存下的一样
  await global.event_list.list_data_overwrite(user.name, library(), true)
  await getUserSpace(user.name).listManage.createSnapshot()
  await new Promise(resolve => setTimeout(resolve, 200))
  pc.disconnect()
  phone.disconnect()
  releaseUserSpace(user.name, true)
  const tablet = user.device('tablet')
  await tablet.connect()
  assert.deepEqual(view(tablet.lists), view(library()))
  assertComplete(tablet.lists.userList)
})

test('a device whose own copy leaves out columns is not rewritten when it returns, nor are the others', async() => {
  const { server, pc, phone } = await setup()
  await phone.connect()
  await phone.edit(edit.create('new', 'New'))
  await server.settle()
  assert.ok(!('source' in phone.lists.userList.find(list => list.id == 'new')!))
  phone.disconnect()
  pc.calls.length = phone.calls.length = 0
  await phone.connect()
  await server.settle()
  assert.deepEqual(pc.calls.map(call => call.name), [])
  assert.ok(!phone.calls.some(call => call.name == 'list_sync_set_list_data'))
})

for (const first of ['the device that has its content', 'a device that missed its content']) {
  test(`with the newest snapshot lost and ${first} connecting first, everything comes back without questions`, async() => {
    const { user, server, pc, phone } = await setup()
    await editEverywhere(pc)
    await server.settle()
    const { snapshotDataManage } = getUserSpace(user.name).listManage
    await new Promise(resolve => setTimeout(resolve, 200))
    pc.disconnect()
    fs.writeFileSync(path.join(snapshotDataManage.snapshotDir, `snapshot_${snapshotDataManage.snapshotInfo.latest!}`), '')
    releaseUserSpace(user.name, true)
    const devices = first.includes('missed') ? [phone, pc] : [pc, phone]
    for (const device of devices) {
      device.calls.length = 0
      await device.connect()
      await server.settle()
      assert.ok(device.lists.loveList.length)
      assert.ok(!device.calls.some(call => call.name == 'list_sync_get_sync_mode'), device.id)
    }
    await user.assertSame([pc, phone], { ...edited, love: ['l2', 'l1'] })
  })
}

const add = (...names: string[]) => ({ action: 'dislike_music_add', data: names.map(name => ({ name, singer: '' })) }) as const
const setupRules = async() => {
  const user = createUser()
  const pc = user.device('pc')
  const phone = user.device('phone')
  pc.rules = 'one\ntwo'
  await pc.connect()
  await phone.connect()
  await user.server.settle()
  assert.deepEqual(rules(phone.rules), ['one', 'two'])
  phone.disconnect()
  const assertSame = async(expected: string[]) => {
    const check = async(when: string) => {
      assert.deepEqual(await user.rules(), expected, `server ${when}`)
      for (const device of [pc, phone]) {
        assert.deepEqual(rules(device.rules), expected, `${device.id} ${when}`)
        assert.deepEqual(await user.baseRules(device), expected, `base of ${device.id} ${when}`)
      }
    }
    await user.server.settle()
    await check('after the sync')
    await phone.reconnect()
    await pc.reconnect()
    await check('after a reconnect')
  }
  return { user, server: user.server, pc, phone, assertSame }
}

for (const request of ['dislike_sync_get_list_data', 'dislike_sync_set_list_data', 'dislike_sync_finished']) {
  test(`dislike: rules added or cleared elsewhere during ${request} are kept and delivered`, async() => {
    const { server, pc, phone, assertSame } = await setupRules()
    await phone.editRules(add('offline'))
    phone.during(request, async() => {
      await pc.editRules({ action: 'dislike_data_overwrite', data: 'two' })
      await pc.editRules(add('three'))
    })
    await phone.connect()
    await server.settle()
    await phone.editRules(add('four'))
    // 只有上传期间的修改会和离线时加的合并，之后的是整个替换
    await assertSame(request == 'dislike_sync_get_list_data' ? ['four', 'offline', 'three', 'two'] : ['four', 'three', 'two'])
  })
}

test('dislike: rules added elsewhere while a device is told that nothing has changed are delivered', async() => {
  const { server, pc, phone, assertSame } = await setupRules()
  phone.during('dislike_sync_finished', async() => pc.editRules(add('three')))
  await phone.connect()
  await server.settle()
  await phone.editRules(add('four'))
  await assertSame(['four', 'one', 'three', 'two'])
})

test('dislike: rules added elsewhere while a new device is paired survive its next connect', async() => {
  const { user, server, pc } = await setupRules()
  for (const [id, own, mode] of [['tablet', '', 'merge_local_remote'], ['laptop', 'own', 'overwrite_remote_local']] as const) {
    const device = user.device(id)
    device.rules = own
    device.mode = mode
    device.during('dislike_sync_get_list_data', async() => {
      await pc.editRules(add(`first ${id}`))
      device.during('dislike_sync_get_list_data', async() => pc.editRules(add(`second ${id}`)))
    })
    await device.connect()
    await server.settle()
    const expected = await user.rules()
    assert.ok(expected.includes(`first ${id}`))
    assert.deepEqual(rules(device.rules), expected)
    await device.reconnect()
    assert.deepEqual(await user.rules(), expected)
    assert.deepEqual(rules(pc.rules), expected)
  }
})

test('dislike: a device that does not answer does not keep a returning one from finishing its sync', async() => {
  const { pc, phone, assertSame } = await setupRules()
  await phone.editRules(add('offline'))
  pc.hold()
  void phone.connect()
  await until(() => phone.link!.socket.moduleReadys.dislike)
  await phone.editRules(add('later'))
  pc.release()
  await assertSame(['later', 'offline', 'one', 'two'])
})

test('dislike: the first edit of a device counts even if it arrives together with the reply that ends its sync', async() => {
  const { pc, phone, assertSame } = await setupRules()
  phone.during('dislike_sync_finished', () => {
    phone.together = 2
    setImmediate(() => { void phone.editRules(add('first')) })
  })
  await phone.connect()
  await assertSame(['first', 'one', 'two'])
})

test('dislike: an edit sent by a device does not count as proof that it has received what is still on its way to it', async() => {
  const { server, pc, phone, assertSame } = await setupRules()
  await phone.connect()
  await server.settle()
  phone.hold()
  await pc.editRules(add('three'))
  await pc.editRules(add('four'))
  await phone.editRules(add('five'))
  await server.settle()
  await phone.reconnect()
  await assertSame(['five', 'four', 'one', 'three', 'two'])
})
