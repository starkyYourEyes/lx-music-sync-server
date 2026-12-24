import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import defaultConfig from '../src/defaultConfig'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-listening-time-'))
global.lx = {
  logPath: path.join(root, 'logs'),
  dataPath: root,
  userPath: path.join(root, 'users'),
  config: { ...defaultConfig, users: [] },
}
fs.mkdirSync(global.lx.userPath, { recursive: true })
const { ListeningTimeStore } = require('../src/modules/listeningTime/store')
const listeningTime = require('../src/modules/listeningTime')
const { getUserDirname, releaseUserSpace } = require('../src/user')
const { getAdvertisedFeatures } = require('../src/modules')

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/** ids that share the first four parts were split from the same counts: id(1), id(1, 2) */
const id = (n: number, branch = 0) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(branch).padStart(12, '0')}`
const song = (name: string, ms: number, plays = 1) => ({ source: 'kw', id: `kw_${name}`, name, singer: 'S', ms, plays })
const counts = (ms: number, plays: number, days: Record<string, number> = {}, songs: any[] = []) => ({ ms, plays, days, songs })
let dirs = 0
const newDir = () => path.join(root, `store${++dirs}`)
const newStore = async(dir = newDir()) => {
  const store = new ListeningTimeStore(dir)
  test.after(() => { clearTimeout(store.timeout) })
  await store.load()
  return store
}
const readFile = (dir: string, id: string) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'))
const settle = async(check: () => boolean) => {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('did not settle')
}
const revisions = (store: any) => store.compare({}, '').revisions

test('an upload extends the current revision, and only what changed is passed on', async() => {
  const store = await newStore()
  const [first, ...rest] = store.push({ id: id(1), from: '', ...counts(5000, 2, { '2026-12-22': 2000, '2026-12-23': 3000 }, [song('a', 2000), song('b', 3000)]) }, 'PC')
  assert.deepEqual([rest.length, first.name, first.from, first.songs.length], [0, 'PC', undefined, 2])

  const change = counts(6000, 3, { '2026-12-23': 4000 }, [song('b', 4000, 2), song('a', 1)])
  for (const from of ['', 'x', `${first.revision}0`, undefined, null]) assert.equal(store.push({ id: id(1), from, ...change }, 'PC'), null, `does not follow: ${String(from)}`)
  assert.deepEqual(revisions(store), { [id(1)]: first.revision })

  const [next] = store.push({ id: id(1), from: first.revision, ...change }, 'PC')
  assert.notEqual(next.revision, first.revision)
  assert.deepEqual(next, { id: id(1), name: 'PC', from: first.revision, revision: next.revision, ...counts(6000, 3, { '2026-12-23': 4000 }, [song('b', 4000, 2)]) })
  assert.deepEqual(store.push({ id: id(1), from: next.revision, ...change }, 'PC'), [], 'nothing new')
  assert.equal(store.push({ id: id(1), from: first.revision, ...change }, 'PC'), null, 'the same upload again')

  const [all] = store.compare({}, 'PC').updates
  assert.deepEqual(all, { id: id(1), name: 'PC', revision: next.revision, ...counts(6000, 3, { '2026-12-22': 2000, '2026-12-23': 4000 }, [song('a', 2000), song('b', 4000, 2)]) })
})

test('a client gets only what it lacks', async() => {
  const store = await newStore()
  const [{ revision }] = store.push({ id: id(1), from: '', ...counts(1000, 1, { '2026-12-22': 1000 }, [song('a', 1000)]) }, 'PC')
  const [latest] = store.push({ id: id(1), from: revision, ...counts(3000, 2, { '2026-12-23': 2000 }, [song('b', 2000)]) }, 'PC')
  const compare = (known: any) => store.compare({ known: { [id(1)]: known } }, 'Phone').updates

  const [change] = compare({ revision })
  assert.deepEqual([change.from, change.revision, change.ms, change.songs], [revision, latest.revision, 3000, [song('b', 2000)]])
  assert.deepEqual(compare({ revision: latest.revision }), [])
  // the checksum in the client (listeningTime/sync.ts in both apps) must give the same number
  assert.deepEqual(compare({ revision: 'other:1', hash: 3591443668 }), [])

  // another server's revision or damaged data: everything is sent
  for (const known of [{ revision: 'other:1', hash: 1 }, { revision: 'x' }, { revision: 7 }, { revision: `${latest.revision}9` }, { hash: '3591443668' }, null, 'x', undefined]) {
    const updates = compare(known)
    assert.deepEqual([updates.length, updates[0].from, updates[0].songs.length], [1, undefined, 2], JSON.stringify(known))
  }
  for (const input of [null, undefined, 'x', [], { known: 1 }]) assert.equal(store.compare(input, 'Phone').updates.length, 1)
  assert.equal(store.compare({}, 'Phone').name, 'Phone')
})

test('new counts are taken only from a client that has seen all the others', async() => {
  const store = await newStore()
  store.push({ id: id(1), from: '', ...counts(1000, 1) }, 'PC')
  const upload = { id: id(2), from: '', ...counts(500, 1) }
  assert.equal(store.push(upload, 'Phone', {}), null, 'they might contain what the PC has already uploaded')
  assert.equal(store.push(upload, 'Phone', revisions(store)).length, 1)
  assert.deepEqual(store.push({ id: id(3), from: '', ...counts(0, 0) }, 'Tablet', revisions(store)), [], 'nothing was heard yet')
  assert.deepEqual(Object.keys(revisions(store)), [id(1), id(2)])
})

test('counts split from others: whoever has not seen the split has to look again before going on', async() => {
  const store = await newStore()
  const [{ revision }] = store.push({ id: id(1), from: '', ...counts(1000, 1, {}, [song('a', 1000)]) }, 'PC')
  const branch = { id: id(1, 1), from: '', ...counts(300, 1, {}, [song('b', 300)]) }
  assert.equal(store.push(branch, 'Copy'), null, 'only during an exchange')

  const known = revisions(store)
  const updates = store.push(branch, 'Copy', known)
  assert.deepEqual(updates.map((update: any) => [update.id, update.from, update.songs.length]), [[id(1, 1), undefined, 1], [id(1), revision, 0]])
  const next = { id: id(1), ...counts(1300, 2, {}, [song('b', 300)]) }
  assert.equal(store.push({ ...next, from: revision }, 'PC'), null, 'this might be the same listening')
  assert.equal(store.push({ ...next, from: updates[1].revision }, 'PC', { ...known, [id(1)]: updates[1].revision }), null, 'the exchange started before the split')
  assert.equal(store.push({ ...next, from: updates[1].revision }, 'PC', revisions(store)).length, 1)
})

test('malformed entries are skipped without losing the rest', async() => {
  const store = await newStore()
  for (const input of [null, 1, {}, { id: '__proto__' }, { id: '../../x', ms: 1 }, { id: id(1).replace('8', 'G'), from: '', ...counts(1, 1) }]) assert.throws(() => store.push(input, 'PC'), /invalid/)
  const [change] = store.push({
    id: id(1),
    from: '',
    ms: 1000.7,
    plays: Infinity,
    since: -5,
    days: { '2026-12-23': 1000, '2026-12-22': -4, __proto__: 5, x: 5, '2026-12-21': '7' },
    songs: [null, 1, song('a', 1000), { ...song('b', 5), id: '' }, { ...song('c', 5), source: 3 }, { ...song('d', 5), name: 7, singer: 'x'.repeat(900) }, song('e', 0, 0), { ...song('f', NaN), plays: -1 }],
  }, 'PC')
  assert.deepEqual([change.ms, change.plays, change.since], [1000, Number.MAX_SAFE_INTEGER, undefined])
  assert.deepEqual(change.days, { '2026-12-23': 1000 })
  assert.deepEqual(change.songs.map((s: any) => [s.id, s.name, s.singer.length]), [['kw_a', 'a', 1], ['kw_d', '', 500]])
})

test('the number of counts is limited', async() => {
  const store = await newStore()
  for (let n = 1; n <= 200; n++) store.push({ id: id(n), from: '', ...counts(1, 1) }, 'PC')
  assert.throws(() => store.push({ id: id(201), from: '', ...counts(1, 1) }, 'PC'), /too many/)
  assert.equal(store.push({ id: id(7), from: revisions(store)[id(7)], ...counts(2, 1) }, 'PC').length, 1)
})

test('counts survive a restart, and a revision never stands for two different contents', async() => {
  const dir = newDir()
  let store = await newStore(dir)
  const push = (from: string, ms: number, names: string[]) => store.push({ id: id(1), from, ...counts(ms, 1, { '2026-12-23': ms }, names.map(name => song(name, 1000))) }, 'PC')
  store.push({ id: id(1), from: '', since: 77, ...counts(1000, 1, { '2026-12-23': 1000 }, [song('a', 1000)]) }, 'PC')
  await store.flush()
  const [lost] = push(revisions(store)[id(1)], 2000, ['b'])

  // a phone that received what the server has lost gets all of the content
  const assertAll = () => {
    const [update] = store.compare({ known: { [id(1)]: { revision: lost.revision } } }, 'Phone').updates
    assert.equal(update.from, undefined)
  }
  const seen = new Set([lost.revision])
  for (let i = 0; i < 3; i++) {
    clearTimeout(store.timeout) // the process dies before the next save
    store = await newStore(dir)
    const [all] = store.compare({}, 'PC').updates
    assert.deepEqual([all.ms, all.since, all.name, all.days, all.songs], [1000, 77, 'PC', { '2026-12-23': 1000 }, [song('a', 1000)]])
    assertAll()
    assert.equal(push(lost.revision, 3000, ['c']), null)
    const [next] = push(all.revision, 4000, ['c'])
    assertAll()
    for (const { revision } of [all, next]) {
      assert.equal(seen.has(revision), false)
      seen.add(revision)
    }
  }
  await store.flush()
  assert.deepEqual(fs.readdirSync(dir), [`${id(1)}.json`])
  assert.equal(readFile(dir, id(1)).ms, 4000)
})

test('a damaged file is kept aside, an unreadable one stops the sync', async() => {
  const dir = newDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${id(1)}.json`), '{"version":1,')
  fs.writeFileSync(path.join(dir, `${id(2)}.json.x.tmp`), 'left over')
  assert.deepEqual(revisions(await newStore(dir)), {})
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith(`${id(1)}.json.corrupt-`)))

  fs.mkdirSync(path.join(dir, `${id(3)}.json`)) // EISDIR stands for any read error
  const blocked = new ListeningTimeStore(dir)
  await assert.rejects(blocked.load())
  fs.rmdirSync(path.join(dir, `${id(3)}.json`))
  await blocked.load()
})

test('a failed save keeps the counts for the next one', async() => {
  const dir = newDir()
  const store = await newStore(dir)
  fs.writeFileSync(dir, 'a file where the directory should be')
  store.push({ id: id(1), from: '', ...counts(1000, 1) }, 'PC')
  await store.flush()
  fs.rmSync(dir)
  await store.flush()
  assert.equal(readFile(dir, id(1)).ms, 1000)
})

// ---- connections

const addUser = (name: string) => {
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath, { recursive: true })
  global.lx.config.users.push({ name, password: 'pw', dataPath })
  test.after(() => { releaseUserSpace(name, true) })
  return path.join(dataPath, 'listeningTime')
}
const connect = (name: string, client: any) => {
  const closers: Array<() => void> = []
  const calls: any[] = []
  let queue: Promise<any> = Promise.resolve()
  const call = (method: string) => async(...args: any[]) => {
    const pending = queue.then(async() => {
      calls.push([method, JSON.parse(JSON.stringify(args[0] ?? null))])
      return client[method]?.(...args)
    })
    queue = pending.catch(() => {})
    return pending
  }
  const socket: any = {
    readyState: 1,
    userInfo: { name },
    keyInfo: { clientId: client.name, deviceName: client.name },
    feature: { listeningTime: {} },
    moduleReadys: { listeningTime: false },
    onClose: (handler: () => void) => { closers.push(handler) },
    remoteQueueListeningTime: Object.fromEntries(['listening_sync_get_state', 'listening_sync_apply', 'listening_sync_finished', 'onListeningSyncUpdate'].map(method => [method, call(method)])),
    calls,
    methods: () => calls.map(([method]) => method.replace('listening_sync_', '')),
    close() {
      this.readyState = 3
      for (const handler of closers) handler()
    },
  }
  return socket
}
/** a device that only ever listens to more; ms is what it has heard so far */
const createClient = (name: string, n: number, ms = 0) => {
  const client = {
    name,
    ms,
    revisions: {} as Record<string, string>,
    upload: () => ({ id: id(n), from: client.revisions[id(n)] ?? '', ...counts(client.ms, 1, { '2026-12-23': client.ms }) }),
    listening_sync_get_state: () => ({ known: {} }),
    listening_sync_apply(state: any) {
      client.revisions = state.revisions
      return client.ms ? [client.upload()] : []
    },
    listening_sync_finished(revisions: any) { Object.assign(client.revisions, revisions) },
  }
  return client
}
const { sync, handler } = listeningTime

test('devices exchange their counts when connecting and while connected', async() => {
  const dir = addUser('alice')
  const pcClient = createClient('pc', 1, 1000)
  const pc = connect('alice', pcClient)
  await sync(pc)
  assert.equal(pc.moduleReadys.listeningTime, true)
  assert.deepEqual(pc.methods(), ['get_state', 'apply', 'finished'])

  const phone = connect('alice', createClient('phone', 2, 500))
  await sync(phone)
  assert.deepEqual(phone.calls[1][1].updates.map((update: any) => [update.name, update.ms]), [['pc', 1000]])
  await settle(() => pc.calls.length == 4)
  assert.deepEqual([pc.calls[3][0], pc.calls[3][1][0].name, pc.calls[3][1][0].ms], ['onListeningSyncUpdate', 'phone', 500])

  pcClient.ms = 2000
  const revision = await handler.listening_sync_push(pc, pcClient.upload())
  await settle(() => phone.calls.length == 4)
  const [update] = phone.calls[3][1]
  assert.deepEqual([update.ms, update.from, update.revision], [2000, pcClient.revisions[id(1)], revision])
  assert.equal(pc.calls.length, 4, 'a device does not get its own upload back')
  pcClient.revisions[id(1)] = revision
  assert.equal(await handler.listening_sync_push(pc, pcClient.upload()), revision, 'nothing new')

  phone.close()
  pc.close()
  await settle(() => fs.existsSync(path.join(dir, `${id(2)}.json`)) && readFile(dir, id(1)).ms == 2000)
})

test('an upload that does not follow is refused, and the exchange is repeated', async() => {
  addUser('bob')
  const client = createClient('pc', 1, 1000)
  const pc = connect('bob', client)
  await sync(pc)
  client.revisions[id(1)] = 'older:1'
  client.ms = 3000
  assert.equal(await handler.listening_sync_push(pc, client.upload()), null)
  await settle(() => pc.methods().length == 6)
  assert.deepEqual(pc.methods().slice(3), ['get_state', 'apply', 'finished'])
  assert.equal(pc.calls[4][1].updates[0].ms, 1000)
  client.ms = 4000
  assert.ok(await handler.listening_sync_push(pc, client.upload()))
  pc.close()
})

test('counts that appear during an exchange are seen before anything new is added', async() => {
  addUser('carol')
  const pcClient = createClient('pc', 1, 1000)
  const pc = connect('carol', pcClient)
  const phoneClient = createClient('phone', 2, 500)
  const { listening_sync_apply: apply } = phoneClient
  let isFirst = true
  const phone = connect('carol', Object.assign(phoneClient, {
    async listening_sync_apply(state: any) {
      const uploads = apply(state)
      if (isFirst) await sync(pc)
      isFirst = false
      return uploads
    },
  }))
  await sync(phone)
  const states = phone.calls.filter(([method]: any) => method == 'listening_sync_apply').map(([, state]: any) => Object.keys(state.revisions))
  assert.deepEqual(states, [[], [id(1)]])
  assert.deepEqual(phone.methods(), ['get_state', 'apply', 'onListeningSyncUpdate', 'get_state', 'apply', 'finished'])
  for (const socket of [pc, phone]) socket.close()
})

test('exchanges on one connection do not overlap', async() => {
  addUser('dave')
  const pc = connect('dave', createClient('pc', 1, 1000))
  await Promise.all([sync(pc), sync(pc), sync(pc)])
  const round = ['get_state', 'apply', 'finished']
  assert.deepEqual(pc.methods(), [...round, ...round, ...round])
  pc.close()
})

test('a client whose uploads never fit does not keep the server busy forever', async() => {
  addUser('erin')
  const pc = connect('erin', { ...createClient('pc', 1), listening_sync_apply: () => [{ id: id(1), from: 'refresh', ...counts(1, 1) }] })
  await sync(pc)
  assert.equal(pc.moduleReadys.listeningTime, false)
  assert.equal(pc.calls.length, 20)
  await assert.rejects(handler.listening_sync_push(pc, { id: id(1), from: '', ...counts(1, 1) }), /not ready/)
  pc.close()
})

test('a device that fails is left out and the others go on', async() => {
  addUser('frank')
  const pcClient = createClient('pc', 1, 1000)
  const pc = connect('frank', pcClient)
  await sync(pc)
  const broken = connect('frank', { ...createClient('broken', 3), listening_sync_get_state() { throw new Error('no database') } })
  await sync(broken)
  assert.equal(broken.moduleReadys.listeningTime, false)
  await assert.rejects(handler.listening_sync_push(broken, { id: id(3), from: '', ...counts(9, 1) }), /not ready/)
  const late = connect('frank', { ...createClient('late', 2), onListeningSyncUpdate() { throw new Error('closed') } })
  await sync(late)
  pcClient.ms = 2000
  assert.ok(await handler.listening_sync_push(pc, pcClient.upload()))
  await settle(() => late.calls.length == 4)
  for (const socket of [pc, broken, late]) socket.close()
})

test('nothing happens when it is switched off or the device does not take part', async() => {
  addUser('grace')
  assert.equal(getAdvertisedFeatures().listeningTime, 1)
  const old = connect('grace', createClient('old client', 1))
  old.feature = {}
  await sync(old)
  global.lx.config['listeningTime.enabled'] = false
  try {
    assert.equal('listeningTime' in getAdvertisedFeatures(), false)
    const pc = connect('grace', createClient('pc', 1))
    await sync(pc)
    assert.deepEqual([...old.calls, ...pc.calls], [])
  } finally {
    global.lx.config['listeningTime.enabled'] = true
  }
})

test('reconnecting right after the last device left does not create a second store', async() => {
  const dir = addUser('heidi')
  const client = createClient('pc', 1)
  for (let i = 0; i < 30; i++) {
    client.ms += 1000
    const pc = connect('heidi', client)
    await sync(pc)
    pc.close()
    if (i % 3 == 0) await new Promise(resolve => setTimeout(resolve, i % 4))
  }
  await settle(() => { try { return readFile(dir, id(1)).ms == client.ms } catch { return false } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(readFile(dir, id(1)).ms, client.ms)
})
