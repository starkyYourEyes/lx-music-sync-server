import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSnapshot } from '../src/modules/listProfile/snapshot'
import { syncListAction, syncListData } from '../src/modules/list/listSyncScope'

const platformIds = ['platform:netease:11:created:123', 'platform:qq_music:22:collected:42', 'platform:kugou:33:created:456']
const ordinary = { id: 'wy_import', name: 'same name', source: 'wy' as const, sourceListId: '123', locationUpdateTime: null, list: [] }
const userList = [ordinary, ...platformIds.map(id => ({ ...ordinary, id }))]
const data = { defaultList: [], loveList: [], userList }

test('platform accounts stay out of list and profile snapshots, including orphan covers', () => {
  const profiles = Object.fromEntries(userList.map(({ id }) => [id, { description: 'notes' }]))
  assert.deepEqual(normalizeSnapshot({ version: 1, profiles, listIds: [ordinary.id, platformIds[0]] }),
    { version: 1, profiles: { [ordinary.id]: profiles[ordinary.id] }, listIds: [ordinary.id] })
  assert.deepEqual(syncListData(data), { ...data, userList: [ordinary] })
  assert.equal(data.userList.length, 4)
  assert.deepEqual(syncListAction({ action: 'list_data_overwrite', data })?.data, syncListData(data))
})

test('filter mixed batches before replay and broadcast without modifying the original', () => {
  const ids = userList.map(l => l.id)
  for (const action of ['list_remove', 'list_music_clear'] as const) {
    assert.deepEqual(syncListAction({ action, data: ids }), { action, data: [ordinary.id] })
    assert.equal(syncListAction({ action, data: platformIds }), null)
  }
  assert.deepEqual(syncListAction({ action: 'list_create', data: { position: 1, listInfos: userList } })?.data, { position: 1, listInfos: [ordinary] })
  assert.deepEqual(syncListAction({ action: 'list_update', data: userList })?.data, [ordinary])
  assert.deepEqual(syncListAction({ action: 'list_update_position', data: { position: 0, ids } })?.data, { position: 0, ids: [ordinary.id] })
  const updates = ids.map(id => ({ id, musicInfo: { id: 'wy_123' } as LX.Music.MusicInfo }))
  assert.deepEqual(syncListAction({ action: 'list_music_update', data: updates })?.data, [updates[0]])
  assert.equal(ids.length, 4)
})

test('only the ordinary side of a move crosses devices, and song ids are never treated as list ids', () => {
  const musicInfos = [{ id: 'wy_123' } as LX.Music.MusicInfo]
  const move = (fromId: string, toId: string) => syncListAction({ action: 'list_music_move', data: { fromId, toId, musicInfos, addMusicLocationType: 'top' } })
  assert.deepEqual(move(platformIds[1], 'love'), { action: 'list_music_add', data: { id: 'love', musicInfos, addMusicLocationType: 'top' } })
  assert.deepEqual(move('love', platformIds[0]), { action: 'list_music_remove', data: { listId: 'love', ids: ['wy_123'] } })
  assert.equal(move(platformIds[0], platformIds[1]), null)
  assert.equal(move('love', ordinary.id)?.action, 'list_music_move')
  for (const listId of platformIds) {
    assert.equal(syncListAction({ action: 'list_music_add', data: { id: listId, musicInfos, addMusicLocationType: 'top' } }), null)
    assert.equal(syncListAction({ action: 'list_music_overwrite', data: { listId, musicInfos } }), null)
    assert.equal(syncListAction({ action: 'list_music_remove', data: { listId, ids: ['wy_123'] } }), null)
    assert.equal(syncListAction({ action: 'list_music_update_position', data: { listId, ids: ['wy_123'], position: 0 } }), null)
  }
  const remove = { action: 'list_music_remove' as const, data: { listId: 'love', ids: platformIds } }
  assert.deepEqual(syncListAction(remove), remove)
})

test('legacy clients receive only shared edits, including during initial sync and later overwrites', async() => {
  const { readPeerLists, setPeerLists, finishPeerLists, sendPeerAction } = require('../src/modules/list/sync/peerLists')
  const changed = { ...ordinary, name: 'renamed' }
  const target = { ...data, userList: [changed, { ...ordinary, id: 'another' }] }
  const calls: LX.Sync.List.ActionList[] = []
  let ready = 0
  const peer = { remoteQueueList: {
    list_sync_get_list_data: async() => data,
    list_sync_finished: async() => { ready++ },
    list_sync_set_list_data: async() => assert.fail('full write would erase device caches'),
    onListSyncAction: async(action: LX.Sync.List.ActionList) => {
      assert.equal(ready, 1)
      assert.ok(!JSON.stringify(action).includes('platform:'))
      calls.push(action)
    },
  } as LX.Sync.ClientSyncListActions }
  assert.deepEqual(readPeerLists(peer, data), { ...data, userList: [ordinary] })
  await setPeerLists(peer, target)
  await finishPeerLists(peer)
  assert.equal(ready, 1)
  assert.ok(calls.some(call => call.action == 'list_create'))
  assert.ok(calls.some(call => call.action == 'list_update'))
  calls.length = 0
  await sendPeerAction(peer, { action: 'list_data_overwrite', data: { ...target, userList: [] } })
  assert.deepEqual(calls, [{ action: 'list_remove', data: [ordinary.id] }])
})
