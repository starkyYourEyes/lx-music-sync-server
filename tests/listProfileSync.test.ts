import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FeaturesList } from '../src/constants'

test('independent server advertises portable playlist profiles', () => {
  assert.ok((FeaturesList as readonly string[]).includes('listProfile'))
})

const snapshot = (profile: Record<string, unknown> = {}, listIds = ['one']) => ({ version: 1, listIds, profiles: { one: profile } })

test('playlist reads and edits wait for persisted membership before profile deletion decisions', async() => {
  const { ListDataManage } = require('../src/modules/list/listDataManage')
  let release!: (value: unknown) => void
  const disk = new Promise(resolve => { release = resolve })
  const lists = new ListDataManage({ getSnapshotInfo: async() => ({ latest: 'saved' }), getSnapshot: async() => disk })
  let readFinished = false
  const read = lists.getListData().then((data: unknown) => { readFinished = true; return data })
  const edit = lists.userListCreate({ id: 'new', name: 'New', position: 1, locationUpdateTime: null })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readFinished, false)
  release({ defaultList: [], loveList: [], userList: [{ id: 'saved', name: 'Saved', list: [], locationUpdateTime: null }] })
  await Promise.all([read, edit])
  assert.deepEqual((await lists.getListData()).userList.map((list: { id: string }) => list.id), ['saved', 'new'])
})

test('profile store persists independent edits and peer bases across restart', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-profiles-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  let store = new ProfileStore(directory)
  const empty = await store.getSnapshot(['one'])
  const first = await store.apply(empty, snapshot({ description: 'before', group: 'mine', accountKey: 'private' }), ['one'])
  await store.acknowledge('phone', first, 'merge_remote_local')
  await Promise.all([
    store.apply(first, snapshot({ description: 'desktop edit', group: 'mine' }), ['one']),
    store.apply(first, snapshot({ description: 'before', group: 'external' }), ['one']),
  ])
  store = new ProfileStore(directory)
  assert.deepEqual((await store.getSnapshot(['one'])).profiles.one, { description: 'desktop edit', group: 'external' })
  assert.equal((await store.getShared('phone'))?.snapshot.profiles.one.description, 'before')
  await store.removeDevice('phone')
  assert.equal(await new ProfileStore(directory).getShared('phone'), undefined)
})

test('confirmed deletion survives stale profiles and restart; unknown future profiles survive', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-profiles-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  let store = new ProfileStore(directory)
  const base = await store.getSnapshot(['one'])
  await store.apply(base, snapshot({ group: 'external' }), ['one'])
  await store.reconcile([], ['one'])
  store = new ProfileStore(directory)
  const deleted = await store.getSnapshot([])
  await store.apply(deleted, snapshot({ group: 'mine' }, []), [])
  assert.deepEqual((await store.getSnapshot([])).profiles, {})
  await store.apply(deleted, { version: 1, listIds: [], profiles: { future: { description: 'arrived first' } } }, [])
  assert.equal((await store.getSnapshot([])).profiles.future.description, 'arrived first')
  await store.reconcile(['one', 'future'])
  await store.apply(await store.getSnapshot(['one', 'future']), snapshot({ description: 'recreated' }), ['one', 'future'])
  assert.equal((await store.getSnapshot(['one', 'future'])).profiles.one.description, 'recreated')
})

test('failed disk replacement keeps the previously committed profile and acknowledgement', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-profiles-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const store = new ProfileStore(directory)
  const first = await store.apply(await store.getSnapshot(['one']), snapshot({ description: 'saved' }), ['one'])
  await store.acknowledge('phone', first, 'merge_local_remote')
  const filename = path.join(directory, 'listProfiles.v1.json')
  await fs.rename(filename, `${filename}.saved`)
  await fs.mkdir(filename)
  await assert.rejects(store.apply(first, snapshot({ description: 'not saved' }), ['one']))
  await assert.rejects(store.acknowledge('phone', snapshot({ description: 'not saved' }), 'merge_local_remote'))
  await fs.rmdir(filename)
  await fs.rename(`${filename}.saved`, filename)
  assert.equal((await store.getSnapshot(['one'])).profiles.one.description, 'saved')
  assert.equal((await store.getShared('phone'))?.snapshot.profiles.one.description, 'saved')
})

test('queued writes sample authoritative membership at commit time instead of reviving deleted lists', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-profiles-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const store = new ProfileStore(directory)
  let live = ['one']
  const base = await store.getSnapshot(live)
  const pending = store.apply(base, snapshot({ description: 'late write' }), async() => live)
  live = []
  await pending
  assert.deepEqual((await store.getSnapshot(async() => live)).profiles, {})
})

test('server snapshot rules preserve portable fields and reject invalid or oversized snapshots', () => {
  const server = require('../src/modules/listProfile/snapshot')
  const base = snapshot({ description: 'base', group: 'mine', coverUrl: 'https://example.com/old' })
  const left = snapshot({ ...base.profiles.one, group: 'external', accountKey: 'secret' })
  const right = snapshot({ ...base.profiles.one, description: '', coverUrl: '' })
  assert.deepEqual(server.mergeSnapshots(left, right, base).profiles.one, { description: '', group: 'external', coverUrl: '' })
  assert.throws(() => server.normalizeSnapshot({ version: 2, listIds: [], profiles: {} }), /Invalid/)
  assert.throws(() => server.normalizeSnapshot(JSON.parse('{"version":1,"listIds":[],"profiles":{"__proto__":{}}}')), /limits/)
  assert.throws(() => server.normalizeSnapshot({ version: 1, listIds: Array(10001).fill('x'), profiles: {} }), /limits/)
  assert.deepEqual(server.normalizeSnapshot(snapshot({ coverUrl: 'file:///local/cover.png', managed: true })).profiles, {})
})

const desktopHelper = path.resolve(process.env.LX_DESKTOP_PROJECT ?? path.join(__dirname, '../../lx-music-desktop'), 'src/common/utils/listProfileSync.js')
const mobileHelper = path.resolve(process.env.LX_MOBILE_PROJECT ?? path.join(__dirname, '../../lx-music-mobile'), 'src/core/listProfile/sync.js')
test('server snapshot rules match desktop and mobile peers', { skip: !existsSync(desktopHelper) || !existsSync(mobileHelper) }, () => {
  const server = require('../src/modules/listProfile/snapshot')
  const desktop = require(desktopHelper)
  const mobile = require(mobileHelper)
  const base = snapshot({ description: 'base', group: 'mine' })
  const left = snapshot({ description: 'desktop', group: 'mine' })
  const right = snapshot({ description: 'mobile', group: 'external' })
  for (const mode of ['merge_local_remote', 'merge_remote_local', 'overwrite_local_remote', 'overwrite_remote_local']) {
    assert.deepEqual(server.mergeSnapshots(left, right, base, mode), desktop.mergeSnapshots(left, right, base, mode))
    assert.deepEqual(server.mergeSnapshots(left, right, base, mode), mobile.mergeSnapshots(left, right, base, mode))
  }
})

test('invalid v1 files are preserved and a new store accepts device metadata', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-corrupt-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  for (const [index, raw] of ['invalid json', '{"version":2}', '{"version":1,"clients":[],"deletedIds":[]}'].entries()) {
    const dir = path.join(directory, String(index))
    await fs.mkdir(dir)
    const file = path.join(dir, 'listProfiles.v1.json')
    await fs.writeFile(file, raw)
    const store = new ProfileStore(dir)
    assert.equal(await store.getShared('phone'), undefined)
    const [backup] = await fs.readdir(dir)
    assert.match(backup, /^listProfiles\.v1\.json\.corrupt-\d+$/)
    assert.equal(await fs.readFile(path.join(dir, backup), 'utf8'), raw)
    await store.apply(await store.getSnapshot(['one']), snapshot({ group: 'mine' }), ['one'])
    assert.equal((await new ProfileStore(dir).getSnapshot(['one'])).profiles.one.group, 'mine')
  }
})

test('server membership skips unsafe and excess IDs while retaining valid profiles', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-members-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const store = new ProfileStore(directory)
  const ids = ['default', 'love', 'one', '__proto__', 'constructor', 'prototype', 'x'.repeat(257), ...Array.from({ length: 10000 }, (_, i) => 'z' + i)]
  const base = await store.getSnapshot(ids)
  assert.equal(base.listIds.length, 10000)
  assert.ok(base.listIds.every((id: string) => !['constructor', 'prototype', '__proto__'].includes(id) && id.length <= 256))
  const excess = ids.find(id => id.startsWith('z') && !base.listIds.includes(id))!
  const next = await store.apply(base, { version: 1, listIds: [], profiles: { one: { group: 'mine' }, [excess]: { group: 'external' } } }, ids)
  assert.deepEqual(next.profiles, { one: { group: 'mine' } })
})

test('old v1 baselines are readable and unreferenced tombstones cannot revive on stale replay', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-retire-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'listProfiles.v1.json')
  const base = snapshot({ group: 'external' })
  const orphan = snapshot({ group: 'mine' }, [])
  const empty = { version: 1, profiles: {}, listIds: [] }
  await fs.writeFile(file, JSON.stringify({ version: 1, snapshot: empty, deletedIds: ['one'], clients: {
    membership: { mode: 'merge_remote_local', snapshot: base },
    metadataOnly: { mode: 'merge_local_remote', snapshot: orphan },
  } }))
  let store = new ProfileStore(directory)
  const saved = async() => JSON.parse(await fs.readFile(file, 'utf8'))
  assert.deepEqual((await store.getShared('membership')).snapshot, base)
  await store.acknowledge('membership', empty, 'merge_remote_local')
  assert.deepEqual((await saved()).deletedIds, ['one'])
  await store.removeDevice('metadataOnly')
  assert.deepEqual((await saved()).deletedIds, [])
  store = new ProfileStore(directory)
  for (const stale of [base, orphan]) assert.deepEqual((await store.apply(empty, stale, [])).profiles, {})
  assert.deepEqual((await store.apply(empty, orphan, ['one'])).profiles, { one: { group: 'mine' } })
})

test('an oversized persisted snapshot stays in place and does not reset baselines', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-size-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'listProfiles.v1.json')
  const raw = JSON.stringify({ version: 1, clients: {}, deletedIds: [], snapshot: snapshot({ description: 'x'.repeat(8 * 1024 * 1024) }) })
  await fs.writeFile(file, raw)
  await assert.rejects(new ProfileStore(directory).getSnapshot(['one']), /limit/)
  assert.deepEqual(await fs.readdir(directory), ['listProfiles.v1.json'])
  assert.equal(await fs.readFile(file, 'utf8'), raw)
})

test('unchanged reads, proposals and confirmations leave the committed file untouched', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-noop-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const store = new ProfileStore(directory)
  const base = await store.getSnapshot(['one'])
  const saved = await store.apply(base, snapshot({ description: 'saved' }), ['one'])
  await store.acknowledge('phone', saved, 'merge_local_remote')
  const file = path.join(directory, 'listProfiles.v1.json')
  const original = await fs.open(file, 'r')
  try {
    const detached = await store.getShared('phone')
    detached.snapshot.profiles.one.description = 'mutated result'
    const local = await store.getSnapshot(['one'])
    local.listIds.length = 0
    assert.deepEqual(await store.apply(saved, saved, ['one']), saved)
    await store.acknowledge('phone', saved, 'merge_local_remote')
    assert.equal((await store.getShared('phone')).snapshot.profiles.one.description, 'saved')
    assert.equal((await fs.stat(file)).ino, (await original.stat()).ino)
  } finally { await original.close() }
})

test('repeated deletion notifications after collection do not rewrite the store', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-repeat-delete-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const store = new ProfileStore(directory)
  await store.getSnapshot(['one'])
  await store.reconcile([], ['one'])
  const file = path.join(directory, 'listProfiles.v1.json')
  const original = await fs.open(file, 'r')
  try {
    await store.reconcile([], ['one'])
    assert.equal((await fs.stat(file)).ino, (await original.stat()).ino)
  } finally { await original.close() }
})

test('a full server membership can receive profile data ahead of a new list', async t => {
  const { ProfileStore } = require('../src/modules/listProfile/store')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-member-limit-'))
  t.after(async() => fs.rm(directory, { recursive: true, force: true }))
  const store = new ProfileStore(directory)
  const ids = Array.from({ length: 10000 }, (_, index) => 'list-' + index)
  const base = await store.getSnapshot(ids)
  const peer = { version: 1, listIds: ['future'], profiles: { future: { group: 'mine' } } }
  const accepted = await store.apply(base, peer, ids)
  assert.deepEqual(accepted.listIds, base.listIds)
  assert.deepEqual(accepted.profiles, peer.profiles)
})
