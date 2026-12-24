import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import defaultConfig from '../src/defaultConfig'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-snapshot-storage-'))
global.lx = { logPath: path.join(root, 'logs'), dataPath: root, userPath: path.join(root, 'users'), config: { ...defaultConfig, users: [] } }
fs.mkdirSync(global.lx.userPath, { recursive: true })
const { getUserSpace, releaseUserSpace, getUserDirname } = require('../src/user') as typeof import('../src/user')
const { syncLog } = require('../src/utils/log4js') as typeof import('../src/utils/log4js')
require('../src/event').createModuleEvent()
test.after(() => { fs.rmSync(root, { recursive: true, force: true }) })

const song = (id: string) => ({ id, name: id, singer: '', source: 'kw', interval: null, meta: {} }) as unknown as LX.Music.MusicInfo
const library = (...ids: string[]) => ({ defaultList: ids.map(song), loveList: [], userList: [] })

/** 歌单和屏蔽规则的存储方式相同，内容不同 */
const kinds = {
  list: {
    manage: (name: string) => getUserSpace(name).listManage,
    write: async(name: string, items: string[]) => global.event_list.list_data_overwrite(name, library(...items), true),
    read: async(name: string) => (await getUserSpace(name).listManage.getListData()).defaultList.map(song => song.id),
  },
  dislike: {
    manage: (name: string) => getUserSpace(name).dislikeManage,
    write: async(name: string, items: string[]) => global.event_dislike.dislike_data_overwrite(name, items.join('\n'), true),
    read: async(name: string) => (await getUserSpace(name).dislikeManage.getDislikeRules()).split('\n').filter(rule => rule),
  },
}
type Kind = keyof typeof kinds

let userCount = 0
const createUser = (kind: Kind) => {
  const name = `user${++userCount}`
  const dataPath = path.join(global.lx.userPath, getUserDirname(name))
  fs.mkdirSync(dataPath, { recursive: true })
  global.lx.config.users.push({ name, password: 'pw', dataPath })
  const { manage, write, read } = kinds[kind]
  const storage = () => manage(name).snapshotDataManage
  /** 等延迟保存写完 */
  const saved = async() => {
    for (let i = 0; i < 200; i++) {
      await delay(10)
      try {
        if (fs.readFileSync(storage().snapshotInfoFilePath, 'utf8') == JSON.stringify(storage().snapshotInfo)) return
      } catch { /* 还没有写 */ }
    }
    assert.fail('snapshotInfo.json was not saved')
  }
  return {
    name,
    storage,
    saved,
    read: async() => read(name),
    /** 改成这些内容，返回快照的名字 */
    async write(...items: string[]) {
      await write(name, items)
      return manage(name).createSnapshot()
    },
    file: (key: string) => path.join(storage().snapshotDir, `snapshot_${key}`),
    base: async(device: string) => manage(name).getDeviceCurrentSnapshotKey(device),
    setBase: async(device: string, key: string) => manage(name).updateDeviceSnapshotKey(device, key),
    /** 服务重启：内存里的都没了，重新从磁盘读 */
    async restart() {
      await saved()
      releaseUserSpace(name, true)
    },
  }
}
/** 记下刷过盘的文件 */
const recordFlushes = (t: TestContext) => {
  const flushed: string[] = []
  const { open } = fs.promises
  t.mock.method(fs.promises, 'open', async(...args: Parameters<typeof open>) => {
    const file = await open(...args)
    const { sync } = file
    file.sync = async() => { flushed.push(path.basename(String(args[0]))); await sync.call(file) }
    return file
  })
  return flushed
}
const damages: Record<string, (file: string) => void> = {
  empty: file => { fs.writeFileSync(file, '') },
  'cut off': file => { fs.truncateSync(file, Math.ceil(fs.statSync(file).size / 2)) },
  missing: file => { fs.unlinkSync(file) },
}

for (const kind of Object.keys(kinds) as Kind[]) {
  for (const [damage, apply] of Object.entries(damages)) {
    test(`${kind}: with the newest snapshot ${damage}, the previous one is used and also becomes the base of the devices that had the lost one`, async() => {
      const user = createUser(kind)
      const first = await user.write('one', 'two')
      await user.setBase('phone', first)
      const second = await user.write('one', 'two', 'three')
      await user.setBase('pc', second)
      await user.restart()
      apply(user.file(second))

      assert.deepEqual(await user.read(), ['one', 'two'])
      assert.equal(await user.base('phone'), first)
      assert.equal(await user.base('pc'), first)

      // 设备把丢掉的内容带回来以后，要重新写出完整的文件
      assert.equal(await user.write('one', 'two', 'three'), second)
      await user.restart()
      assert.deepEqual(await user.read(), ['one', 'two', 'three'])
    })
  }

  test(`${kind}: the first thing asked after a restart can be the base of a device that had the lost snapshot`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    const second = await user.write('one', 'two')
    await user.setBase('pc', second)
    const file = user.file(second)
    await user.restart()
    fs.writeFileSync(file, '')
    assert.equal(await user.base('pc'), first)
  })

  test(`${kind}: going back to earlier content writes its snapshot again if the file was damaged in the meantime`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    await user.write('one', 'two')
    fs.writeFileSync(user.file(first), '')
    assert.equal(await user.write('one'), first)
    await user.restart()
    assert.deepEqual(await user.read(), ['one'])
  })

  test(`${kind}: going back to earlier content leaves its intact snapshot alone, or a power loss could damage what had already reached the disk`, async() => {
    const user = createUser(kind)
    const stat = () => { const { ino, mtimeMs } = fs.statSync(user.file(first)); return { ino, mtimeMs } }
    const first = await user.write('one')
    await user.saved()
    const before = stat()
    await user.write('one', 'two')
    assert.equal(await user.write('one'), first)
    assert.deepEqual(stat(), before)
  })

  test(`${kind}: with no snapshot left, devices are treated as new ones, so that nothing is taken as deleted by them`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    await user.setBase('phone', first)
    const second = await user.write('one', 'two')
    await user.setBase('pc', second)
    await user.restart()
    fs.writeFileSync(user.file(first), '')
    fs.unlinkSync(user.file(second))

    assert.deepEqual(await user.read(), [])
    assert.ok(!await user.base('phone'))
    assert.ok(!await user.base('pc'))
  })

  test(`${kind}: a snapshot that is there but cannot be read stops the sync instead of being taken as lost`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    const second = await user.write('one', 'two')
    await user.setBase('pc', second)
    await user.restart()
    const file = user.file(second)
    fs.renameSync(file, file + '.kept')
    fs.mkdirSync(file)

    await assert.rejects(user.read(), { code: 'EISDIR' })
    await assert.rejects(user.base('pc'), { code: 'EISDIR' })
    assert.equal(user.storage().snapshotInfo.latest, second)
    assert.deepEqual(user.storage().snapshotInfo.list, [first])
    assert.equal(user.storage().snapshotInfo.clients.pc.snapshotKey, second)

    // 问题解决以后，不用重启就能继续
    fs.rmdirSync(file)
    fs.renameSync(file + '.kept', file)
    assert.deepEqual(await user.read(), ['one', 'two'])
  })

  test(`${kind}: the base of a device that is there but cannot be read stops its sync instead of making it a new device`, async t => {
    const user = createUser(kind)
    const first = await user.write('one')
    await user.setBase('phone', first)
    await user.write('one', 'two')
    fs.renameSync(user.file(first), user.file(first) + '.kept')
    fs.mkdirSync(user.file(first))
    const warn = t.mock.method(syncLog, 'warn', () => {})
    await assert.rejects(user.storage().getSnapshot(first), { code: 'EISDIR' })
    assert.equal(warn.mock.callCount(), 1, 'nobody else logs the reason')
    fs.rmdirSync(user.file(first))
    assert.equal(await user.storage().getSnapshot(first), null)
  })

  test(`${kind}: an index that has lost its newest snapshot is rebuilt, or every device would be emptied`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    await user.setBase('phone', first)
    await user.restart()
    const { snapshotInfoFilePath } = user.storage()
    await user.restart()
    const { latest, ...info } = JSON.parse(fs.readFileSync(snapshotInfoFilePath, 'utf8'))
    assert.equal(latest, first)
    for (const damaged of [info, { ...info, latest: null }, { ...info, latest: null, clients: {}, list: [first] }]) {
      fs.writeFileSync(snapshotInfoFilePath, JSON.stringify(damaged))
      assert.deepEqual(await user.read(), ['one'])
      assert.ok(!await user.base('phone'))
      await user.restart()
    }
  })

  for (const [damage, content] of [['empty', ''], ['cut off', '{"latest":"0123'], ['without content', 'null']]) {
    test(`${kind}: an index file that is ${damage} is rebuilt from the snapshots and kept for inspection`, async() => {
      const user = createUser(kind)
      const first = await user.write('one')
      await user.setBase('phone', first)
      const second = await user.write('one', 'two')
      await user.restart()
      const time = Date.now() / 1000
      fs.utimesSync(user.file(first), time - 20, time - 20)
      fs.utimesSync(user.file(second), time - 10, time - 10)
      const { snapshotInfoFilePath } = user.storage()
      await user.restart()
      fs.writeFileSync(snapshotInfoFilePath, content)

      assert.deepEqual(await user.read(), ['one', 'two'])
      assert.deepEqual(user.storage().snapshotInfo.list, [first])
      assert.ok(!await user.base('phone'))
      const kept = fs.readdirSync(path.dirname(snapshotInfoFilePath)).filter(name => name.startsWith('snapshotInfo.json.corrupt-'))
      assert.equal(kept.length, 1)
      assert.equal(fs.readFileSync(path.join(path.dirname(snapshotInfoFilePath), kept[0]), 'utf8'), content)
    })
  }

  test(`${kind}: snapshots without an index do not count as a new user, the server may have stopped before it stored the rebuilt one`, async() => {
    const user = createUser(kind)
    await user.write('one')
    await user.restart()
    const { snapshotInfoFilePath } = user.storage()
    fs.writeFileSync(snapshotInfoFilePath, '')
    releaseUserSpace(user.name, true)
    assert.deepEqual(await user.read(), ['one'])
    assert.ok(!fs.existsSync(snapshotInfoFilePath))
    releaseUserSpace(user.name, true)
    assert.deepEqual(await user.read(), ['one'])
  })
}

test('dislike: having no rules is a state of its own, not a damaged snapshot', async() => {
  const user = createUser('dislike')
  await user.write('one')
  const empty = await user.write()
  await user.setBase('pc', empty)
  await user.restart()
  assert.equal(fs.statSync(user.file(empty)).size, 0)
  assert.deepEqual(await user.read(), [])
  assert.equal(await user.base('pc'), empty)
  assert.equal(user.storage().snapshotInfo.latest, empty)
})

test('dislike: rules are not reported as empty while they are still being read', async() => {
  const user = createUser('dislike')
  await user.write('one')
  await user.restart()
  assert.equal(await getUserSpace(user.name).dislikeManage.dislikeDataManage.getDislikeRules(), 'one')
  await user.restart()
  await global.event_dislike.dislike_music_add(user.name, [{ name: 'two', singer: '' }], true)
  assert.equal(await getUserSpace(user.name).dislikeManage.getDislikeRules(), 'one\ntwo')
})

test('a write that fails part-way leaves every file as it was', { skip: process.platform == 'win32' }, async() => {
  // 限制文件大小：写到一半就会失败，和磁盘写满一样
  const list = createUser('list')
  const dislike = kinds.dislike
  const first = await list.write('one')
  const second = await list.write('one', 'two')
  await dislike.write(list.name, ['rule'])
  const rules = await dislike.manage(list.name).createSnapshot()
  const { dataManage } = getUserSpace(list.name)
  for (let i = 0; i < 101; i++) {
    const clientId = `device-${i}`.padEnd(24, '=')
    dataManage.saveClientKeyInfo({ clientId, deviceName: clientId, key: clientId, isMobile: false, lastConnectDate: 0 })
    await list.setBase(clientId, i ? second : first)
    await dislike.manage(list.name).updateDeviceSnapshotKey(clientId, rules)
  }
  await list.restart()
  await delay(200)
  const files = [
    dataManage.devicesFilePath, list.storage().snapshotInfoFilePath, dislike.manage(list.name).snapshotDataManage.snapshotInfoFilePath,
    list.file(first), list.file(second),
  ]
  await list.restart()
  await delay(200)
  const before = files.map(file => fs.readFileSync(file, 'utf8'))
  assert.ok(before.slice(0, 3).every(content => content.length > 8192))

  const { status, stdout, stderr } = spawnSync('sh', ['-c', 'ulimit -f 16; exec "$0" "$@"', process.execPath,
    '-r', 'ts-node/register', '-r', 'tsconfig-paths/register', path.join(__dirname, 'fixtures/fullDisk.ts'), root, list.name], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  assert.match(stdout, /edited/)

  for (const [index, file] of files.entries()) {
    assert.ok(fs.readFileSync(file, 'utf8') == before[index], `${file} was changed`)
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), [])
  }
  assert.deepEqual(await list.read(), ['one', 'two'])
})

for (const kind of Object.keys(kinds) as Kind[]) {
  test(`${kind}: snapshots that are cleared before they reach the disk do not keep the index from being saved`, async() => {
    const user = createUser(kind)
    global.lx.config.users.at(-1)!.maxSnapshotNum = 0
    let count = 0
    for (const end = Date.now() + 400; Date.now() < end;) {
      await user.write(`item ${++count}`)
      await new Promise(resolve => { setImmediate(resolve) })
    }
    await user.restart()
    assert.deepEqual(await user.read(), [`item ${count}`])
  })

  test(`${kind}: a snapshot that someone deletes before it has reached the disk does not keep the index from ever being saved again`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    await user.setBase('phone', first)
    fs.unlinkSync(user.file(first))
    await user.write('one', 'two')
    await user.restart()
    assert.deepEqual(await user.read(), ['one', 'two'])
  })

  test(`${kind}: only the snapshots the index needs are flushed, or a slow disk could not keep up with many changes in a row`, async t => {
    const user = createUser(kind)
    const flushed = recordFlushes(t)
    const first = await user.write('one')
    await user.setBase('phone', first)
    let latest = first
    for (let i = 0; i < 40; i++) latest = await user.write('one', `item ${i}`)
    await user.saved()
    const snapshots = flushed.filter(name => name.startsWith('snapshot_'))
    assert.ok(snapshots.includes(`snapshot_${first}`))
    assert.ok(snapshots.includes(`snapshot_${latest}`))
    assert.ok(snapshots.length < 10, `${snapshots.length} snapshots flushed`)
  })

  test(`${kind}: a backup that is used again after a restart is flushed, it may never have reached the disk`, async t => {
    const user = createUser(kind)
    const first = await user.write('one')
    const second = await user.write('one', 'two')
    await user.write('one', 'two', 'three')
    await user.restart()
    const flushed = recordFlushes(t)
    assert.equal(await user.write('one'), first)
    await user.setBase('phone', second)
    await user.saved()
    assert.deepEqual(flushed.filter(name => name.startsWith('snapshot_')).sort(), [`snapshot_${first}`, `snapshot_${second}`].sort())
  })

  test(`${kind}: a negative number of backups means that all of them are kept`, async t => {
    const user = createUser(kind)
    global.lx.config.users.at(-1)!.maxSnapshotNum = -1
    const keys: string[] = []
    for (let i = 0; i < 15; i++) keys.push(await user.write(`item ${i}`))
    await user.saved()
    const rename = t.mock.method(fs.promises, 'rename')
    await delay(300)
    assert.equal(rename.mock.callCount(), 0)
    assert.deepEqual(keys.filter(key => !fs.existsSync(user.file(key))), [])
  })

  test(`${kind}: old snapshots are cleared even if there is another change during every save`, async t => {
    const user = createUser(kind)
    global.lx.config.users.at(-1)!.maxSnapshotNum = 2
    let count = 0
    const change = async() => user.write(`item ${++count}`)
    const { rename } = fs.promises
    const mock = t.mock.method(fs.promises, 'rename', async(from: string, to: string) => {
      await change()
      await rename(from, to)
    })
    for (let i = 0; i < 6; i++) {
      await change()
      await delay(150)
    }
    assert.ok(mock.mock.callCount() > 3)
    const names = fs.readdirSync(user.storage().snapshotDir)
    assert.ok(names.length < 8, `${names.length} snapshots left after ${count} changes`)
    mock.mock.restore()
    await user.restart()
    assert.deepEqual(await user.read(), [`item ${count}`])
  })

  test(`${kind}: a device that confirms a change late is not recorded with a snapshot that has been cleared since`, async() => {
    const user = createUser(kind)
    global.lx.config.users.at(-1)!.maxSnapshotNum = 1
    const first = await user.write('one')
    await user.setBase('phone', first)
    const second = await user.write('one', 'two')
    for (const item of ['three', 'four', 'five']) await user.write('one', item)
    await user.saved()
    await delay(150)
    assert.ok(!fs.existsSync(user.file(second)))
    await user.setBase('phone', second)
    assert.equal(await user.base('phone'), first)
    assert.ok(await user.storage().getSnapshot(first))
  })

  test(`${kind}: a device is not recorded with a snapshot the server no longer knows about, or what came with it would be deleted from the device`, async t => {
    const user = createUser(kind)
    const first = await user.write('one')
    await user.setBase('phone', first)
    await user.saved()
    const rename = t.mock.method(fs.promises, 'rename', async() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }) })
    const second = await user.write('one', 'two')
    await delay(200)
    assert.ok(rename.mock.callCount())
    releaseUserSpace(user.name, true)
    rename.mock.restore()
    assert.deepEqual(await user.read(), ['one'])
    await user.setBase('phone', second)
    assert.equal(await user.base('phone'), first)
  })

  test(`${kind}: a snapshot that is needed again while old ones are being cleared is kept`, async() => {
    const user = createUser(kind)
    global.lx.config.users.at(-1)!.maxSnapshotNum = 1
    for (let i = 0; i < 40; i++) await user.write(`item ${i}`)
    const clearing = user.storage().clearOldSnapshot()
    const key = await user.write('item 37')
    await clearing
    assert.equal(user.storage().snapshotInfo.latest, key)
    assert.ok(fs.existsSync(user.file(key)))
  })

  test(`${kind}: old snapshots are cleared even if the index cannot be saved, or a full disk would stay full`, async t => {
    const user = createUser(kind)
    global.lx.config.users.at(-1)!.maxSnapshotNum = 2
    const first = await user.write('first')
    await user.setBase('phone', first)
    await user.saved()
    const { snapshotDir } = user.storage()
    const check = (file: unknown) => {
      if (String(file).startsWith(path.dirname(snapshotDir)) && fs.readdirSync(snapshotDir).length > 8) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    }
    const { writeFileSync, promises: { open } } = fs
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => { check(args[0]); writeFileSync(...args) })
    t.mock.method(fs.promises, 'open', async(...args: Parameters<typeof open>) => { if (args[1] != 'r+') check(args[0]); return open(...args) })
    // 存索引之前就写满了
    let count = 0
    const change = async() => { await user.write(`item ${++count}`) }
    await assert.rejects(async() => { while (count < 20) await change() }, { code: 'ENOSPC' })
    await delay(300)
    await change()
    // 磁盘上的索引用到的不能删
    await user.restart()
    assert.deepEqual(await user.read(), [`item ${count}`])
    assert.equal(await user.base('phone'), first)
    assert.ok(await user.storage().getSnapshot(first))
  })

  test(`${kind}: a change that could not be saved is undone, or it would later count as known to devices that never got it`, async() => {
    const user = createUser(kind)
    const first = await user.write('one')
    const { snapshotDir } = user.storage()
    fs.renameSync(snapshotDir, snapshotDir + '.kept')
    await assert.rejects(user.write('one', 'two'), { code: 'ENOENT' })
    fs.renameSync(snapshotDir + '.kept', snapshotDir)
    assert.deepEqual(await user.read(), ['one'])
    assert.equal(user.storage().snapshotInfo.latest, first)
    await user.write('one', 'three')
    await user.restart()
    assert.deepEqual(await user.read(), ['one', 'three'])
  })
}

test('saves of one file never overlap, and the last content wins', async() => {
  const { createSaver } = require('../src/utils/atomicFile') as typeof import('../src/utils/atomicFile')
  let content = 0
  let active = 0
  const written: number[] = []
  const save = createSaver('test', async() => {
    assert.equal(active++, 0)
    const value = content
    if (value == 2) {
      active--
      throw new Error('disk full')
    }
    await delay(150)
    written.push(value)
    active--
  })
  for (content = 1; content < 6; content++) {
    save()
    await delay(130)
  }
  content = 6
  save()
  await delay(600)
  assert.equal(written.at(-1), 6)
  assert.equal(active, 0)
})
