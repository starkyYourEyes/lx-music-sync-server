// @ts-nocheck -- 直接运行相邻的桌面端、手机端项目里的客户端代码
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createMsg2call } from 'message2call'
import defaultConfig from '../src/defaultConfig'

const desktop = path.resolve(process.env.LX_DESKTOP_PROJECT ?? path.join(__dirname, '../../lx-music-desktop'))
const mobile = path.resolve(process.env.LX_MOBILE_PROJECT ?? path.join(__dirname, '../../lx-music-mobile'))
const sources = [path.join(desktop, 'src/common/listeningTime/sync.ts'), path.join(mobile, 'src/shared/listeningTime/sync.ts')]
const loader = path.join(desktop, 'scripts/test-utils/load-ts-module.js')

if (!sources.concat(loader).every(file => fs.existsSync(file))) {
  test('listening time integration requires the desktop and mobile checkouts', { skip: true }, () => {})
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-listening-integration-'))
  global.lx = { logPath: path.join(root, 'logs'), dataPath: root, userPath: path.join(root, 'users'), config: { ...defaultConfig, users: [] } }
  fs.mkdirSync(global.lx.userPath, { recursive: true })
  const { getUserDirname } = require('../src/user')
  const clients = sources.map(file => require(loader)(file))
  const { createCounts, getListeningSyncBackup, parseListeningSyncData, restoreListeningSyncData } = clients[1]
  test.after(async() => {
    await saving
    fs.rmSync(root, { recursive: true, force: true })
  })

  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value))
  const turn = async() => new Promise(resolve => setImmediate(resolve))
  const settle = async(turns = 60) => { for (let i = 0; i < turns; i++) await turn() }
  // 测试里的定时器都是假的，等文件读写要用真的
  const { setTimeout: realTimeout } = global
  let inFlight = 0
  /** 等所有设备交换完、没有消息在路上 */
  const settleAll = async devices => {
    for (let quiet = 0, tries = 0; quiet < 3; tries++) {
      assert.ok(tries < 3000, 'the exchange did not finish')
      await settle(10)
      await new Promise(resolve => realTimeout(resolve, 1))
      quiet = inFlight == 0 && devices.every(device => device.link?.isFinished) ? quiet + 1 : 0
    }
  }
  const random = seed => () => {
    seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }

  const listen = (counts, name, ms, day) => {
    const key = `kw:${name}`
    const song = counts.songs[key] ?? { source: 'kw', id: name, name, singer: '', ms: 0, plays: 0 }
    counts.songs[key] = { ...song, ms: song.ms + ms, plays: song.plays + 1 }
    counts.days[day] = (counts.days[day] ?? 0) + ms
    counts.ms += ms
    counts.plays++
  }

  // 进程退出后不会再写文件，所以重启前要等正在写的写完
  const { ListeningTimeStore } = require('../src/modules/listeningTime/store')
  const { flush } = ListeningTimeStore.prototype
  let saving = Promise.resolve()
  ListeningTimeStore.prototype.flush = async function() {
    const result = flush.call(this)
    saving = Promise.all([saving, result])
    return result
  }
  /** 服务端进程，restart 是异常退出后再启动，没存盘的都没了 */
  const createService = () => {
    const file = require.resolve('../src/modules/listeningTime')
    const service = {
      module: null,
      links: new Set(),
      async restart() {
        for (const link of service.links) link.lose()
        await saving
        delete require.cache[file]
        service.module = require(file)
      },
    }
    return service
  }
  /** 消息要过几轮才到，断线后不再到达 */
  const connect = (service, userName, device, chance) => {
    let isOpen = true
    const closers = []
    const { module } = service
    const deliver = to => value => {
      const text = JSON.stringify(value)
      inFlight++
      void settle(1 + Math.floor(chance() * 3)).then(() => {
        inFlight--
        if (isOpen) to().message(JSON.parse(text))
      })
    }
    const socket = { readyState: 1, userInfo: { name: userName }, keyInfo: { clientId: device.clientId, deviceName: device.name }, feature: { listeningTime: {} }, moduleReadys: {}, onClose: handler => { closers.push(handler) } }
    let remote = null
    const { sync } = device
    const serverRpc = createMsg2call({ funcsObj: module.handler, timeout: 1000, onCallBeforeParams: args => [socket, ...args], sendMessage: deliver(() => clientRpc) })
    const clientRpc = createMsg2call({
      timeout: 1000,
      sendMessage: deliver(() => serverRpc),
      funcsObj: {
        listening_sync_get_state: sync.getState,
        listening_sync_apply: sync.apply,
        listening_sync_finished(revisions) {
          remote ??= clientRpc.createQueueRemote('listeningTime')
          sync.finish(remote, revisions)
          link.isFinished = true
        },
        onListeningSyncUpdate: sync.receive,
      },
    })
    socket.remoteQueueListeningTime = serverRpc.createQueueRemote('listeningTime')
    const link = {
      isFinished: false,
      /** 服务端没有机会做任何事 */
      lose() {
        if (!isOpen) return
        isOpen = false
        service.links.delete(link)
        if (remote) sync.disconnect(remote)
        clientRpc.destroy()
        device.link = null
      },
      close() {
        if (!isOpen) return
        link.lose()
        socket.readyState = 3
        for (const handler of closers) handler()
        serverRpc.destroy()
      },
    }
    service.links.add(link)
    device.link = link
    void module.sync(socket)
  }

  let devices = 0
  const createDevice = (name, from = { counts: createCounts(), saved: null }) => {
    const { createListeningSync } = clients[devices % 2]
    const device = {
      name,
      clientId: `client${++devices}`,
      counts: clone(from.counts),
      saved: clone(from.saved),
      link: null,
      restart() {
        device.link?.close()
        const timers = device.timers = new Set()
        device.sync = createListeningSync({
          async readLocal() { await turn(); return clone(device.counts) },
          async read() { await turn(); return clone(device.saved) },
          async write(data) {
            const value = clone(data)
            await turn()
            // 进程已经退出的话就没有写成
            if (device.timers === timers) device.saved = value
          },
          createId: randomUUID,
          delay(callback) { timers.add(callback); return () => { timers.delete(callback) } },
          onChange() {},
          onError() {},
        })
      },
      async fire() {
        for (const callback of [...device.timers]) {
          device.timers.delete(callback)
          callback()
        }
      },
      async total() {
        const total = await device.sync.getTotal(clone(device.counts))
        return total?.counts ?? clone(device.counts)
      },
    }
    device.restart()
    return device
  }
  const compact = counts => ({ ms: counts.ms, plays: counts.plays, days: counts.days, songs: Object.fromEntries(Object.entries(counts.songs).filter(([, song]) => song.ms || song.plays).map(([key, song]) => [key, [song.ms, song.plays]]).sort()) })
  const sortDays = counts => ({ ...counts, days: Object.fromEntries(Object.entries(counts.days).filter(([, ms]) => ms).sort()) })

  const weights = { listen: 8, connect: 6, push: 5, wait: 5, drop: 2, restart: 1, restartServer: 1 }
  const hardWeights = { ...weights, backUp: 1, rollBack: 1, copy: 1, restore: 1 }
  /** 随机的操作：[做什么, 哪台设备, 参数, 之后等不等] */
  const createSteps = (seed, isHard) => {
    const chance = random(seed)
    const pick = list => list[Math.floor(chance() * list.length)]
    const names = Object.entries(isHard ? hardWeights : weights).flatMap(([name, weight]) => Array(weight).fill(name))
    const createParams = {
      listen: () => Array.from({ length: 1 + chance() * 6 }, () => [`s${Math.floor(chance() * 40)}`, 1000 + Math.floor(chance() * 9000), pick(['2026-12-21', '2026-12-22', '2026-12-23'])]),
      wait: () => Math.floor(5 + chance() * 60),
      restore: () => chance(),
    }
    return Array.from({ length: 150 }, () => {
      const name = pick(names)
      return [name, Math.floor(chance() * 6), createParams[name]?.(), chance() < 0.5]
    })
  }

  let runs = 0
  const run = async(seed, isHard, steps = createSteps(seed, isHard)) => {
    const chance = random(seed + 0.5)
    const userName = `user${++runs}`
    global.lx.config.users.push({ name: userName, password: 'pw' })
    fs.mkdirSync(path.join(global.lx.userPath, getUserDirname(userName)), { recursive: true })
    const service = createService()
    await service.restart()
    const all = ['PC', 'Phone', 'Laptop'].map(name => createDevice(name))
    // 编号要等第一次连接才有；没有编号就被复制走的数据，只能靠历史够长来认，这里不测
    if (isHard) for (const device of all) await device.sync.getState()
    const truth = createCounts()
    const backups = []
    const operations = {
      listen(device, entries) {
        for (const entry of entries) {
          listen(device.counts, ...entry)
          listen(truth, ...entry)
          device.sync.onLocalChange()
        }
      },
      push: async device => device.fire(),
      connect: device => { if (!device.link) connect(service, userName, device, chance) },
      drop: device => { device.link?.close() },
      restart: device => { device.restart() },
      restartServer: async() => service.restart(),
      wait: async(device, turns) => settle(turns),
      backUp: device => { backups.push(clone({ counts: device.counts, saved: device.saved && getListeningSyncBackup(device.saved) })) },
      /** 整个数据目录回到以前的样子 */
      rollBack(device) {
        const { snapshot } = device
        device.snapshot = clone({ counts: device.counts, saved: device.saved })
        if (!snapshot) return
        device.restart()
        Object.assign(device, clone(snapshot))
      },
      copy(device) {
        if (all.length >= 6) return
        device.restart()
        all.push(createDevice(`${device.name}2`, device))
      },
      async restore(device, position) {
        const backup = clone(backups[Math.floor(position * backups.length)])
        if (!backup) return
        let saved
        await device.sync.replace(async data => {
          await turn()
          saved = clone(restoreListeningSyncData({ data, counts: device.counts }, { data: parseListeningSyncData(backup.saved), counts: backup.counts }, randomUUID))
        })
        // 提示恢复好了、等应用关掉的这段时间
        await settle(Math.floor(position * 1000) % 30)
        device.restart()
        Object.assign(device, { counts: backup.counts, saved })
      },
    }
    const log = []
    for (const [name, index, param, isWaiting] of steps) {
      const device = all[index % all.length]
      log.push(`${device.name}.${name}`)
      await operations[name](device, param)
      if (isWaiting) await settle(3)
    }

    // 都连上，等该传的传完
    for (let round = 0; round < 3; round++) {
      for (const device of all) operations.connect(device)
      await settleAll(all)
      for (const device of all) await device.fire()
      await settleAll(all)
      if (round < 2) for (const device of all) if (chance() < 0.5) device.link?.close()
    }
    const totals = (await Promise.all(all.map(async device => device.total()))).map(counts => sortDays(compact(counts)))
    const context = `seed ${seed}: ${log.slice(-60).join(' ')}`
    for (const total of totals) assert.deepEqual(total, totals[0], `devices disagree, ${context}`)
    if (isHard) {
      // 回退、复制数据以后有些时长分不清属于哪一段，可以少算，但任何一项都不能多算
      for (const [key, [ms, plays]] of Object.entries(totals[0].songs)) {
        const song = truth.songs[key]
        assert.ok(song && ms <= song.ms && plays <= song.plays, `${key} counted twice, ${context}`)
      }
      for (const [day, ms] of Object.entries(totals[0].days)) assert.ok(ms <= truth.days[day], `${day} counted twice, ${context}`)
      assert.ok(totals[0].ms <= truth.ms && totals[0].plays <= truth.plays, `total counted twice, ${context}`)
    } else assert.deepEqual(totals[0], sortDays(compact(truth)), context)
    for (const device of all) device.link?.close()
    await settle(30)
    return totals[0].ms / truth.ms
  }

  const count = Number(process.env.SEEDS ?? 40)
  const start = Number(process.env.SEED ?? 1)
  test.before(() => { mock.timers.enable({ apis: ['setTimeout'] }) })
  test.after(() => { mock.timers.reset() })
  test('every device ends up with exactly what was heard, whatever is interrupted', async() => {
    for (let seed = start; seed < start + count; seed++) await run(seed, false)
  })
  test('restored backups, copied and rolled back data never count anything twice', async() => {
    const kept = []
    for (let seed = start; seed < start + count; seed++) kept.push(await run(seed, true))
    if (process.env.SEEDS) console.log('share of the listening time that was kept:', kept.map(value => value.toFixed(2)).sort().join(' '))
  })
}
