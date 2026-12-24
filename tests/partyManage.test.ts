import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { PartyManage, partyManage } from '../src/modules/party/manage'
import { sync } from '../src/modules/party/sync/sync'

type Received = LX.Sync.Party.NotifyAction['data']

/** 房间建好、两个人都已加入的时间 */
const START = 1_700_000_000_000
const MINUTE = 60_000

const song = (id: string, source = 'kw') => ({
  id, source, name: `歌 ${id}`, singer: '歌手', interval: '04:00', meta: { songId: id, albumName: '' },
}) as unknown as LX.Music.MusicInfo

const songIds = (room: LX.Party.RoomSnapshot) => room.playback.queue.map(item => item.musicInfo.id)

/** 让已经发出的推送被确认 */
const settle = async() => new Promise<void>(resolve => { setImmediate(resolve) })

const createServer = () => {
  const manage = new PartyManage()
  const clients = new Set<any>()
  manage.registerSocketServer({ clients } as unknown as LX.SocketServer)
  const connect = (clientId: string, { userName = 'user', deviceName = `${clientId} 的手机` } = {}) => {
    const received: Received[] = []
    let hold: Promise<void> | null = null
    const socket: any = {
      readyState: 1,
      keyInfo: { clientId, deviceName },
      userInfo: { name: userName },
      moduleReadys: { party: true },
      remoteQueueParty: {
        async onPartySyncAction(action: LX.Sync.Party.NotifyAction) {
          received.push(action.data)
          await hold
        },
      },
      close() { this.readyState = 3 },
    }
    clients.add(socket)
    manage.syncSocket(socket)
    return {
      socket: socket as LX.Socket,
      received,
      last: () => received.at(-1),
      /** 客户端收到推送后迟迟不确认 */
      holdAcks() {
        let release = () => {}
        hold = new Promise<void>(resolve => { release = () => { hold = null; resolve() } })
        return release
      },
      disconnect() {
        socket.readyState = 3
        clients.delete(socket)
        manage.handleSocketClose(socket)
      },
    }
  }
  return { manage, connect }
}

/** 旧客户端每次都带上全部字段 */
const legacyPush = (id: string, rest: Partial<LX.Party.PlaybackUpdateParams> = {}): LX.Party.PlaybackUpdateParams => ({
  currentMusic: song(id), currentIndex: -1, playing: true, progress: 0, progressAt: Date.now(), duration: 240_000, rate: 1, ...rest,
})

describe('一起听房间', () => {
  beforeEach(() => { mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START - 1 }) })
  afterEach(() => { mock.timers.reset() })

  const createRoom = (input: LX.Party.RoomCreateParams = {}) => {
    const server = createServer()
    const host = server.connect('host')
    const guest = server.connect('guest')
    const room = server.manage.createRoom(host.socket, { controlMode: 'all', displayName: '小明', ...input })
    mock.timers.tick(1)
    server.manage.joinRoom(guest.socket, { roomCode: room.roomCode, displayName: '小红', password: input.password })
    return { ...server, host, guest, room }
  }
  /** 房主从自己的列表里放一首歌，并且已经出声 */
  const play = (manage: PartyManage, socket: LX.Socket, id: string, rest: Partial<LX.Party.PlaybackUpdateParams> = {}) => {
    manage.updatePlayback(socket, { start: true, currentMusic: song(id), currentIndex: -1, playing: true, progress: 0, ...rest })
    return manage.updatePlayback(socket, { started: true, progress: 0 })
  }

  describe('进度', () => {
    it('以服务端收到的时间为准，不受发送方时钟影响', () => {
      const { manage, host } = createRoom()
      const room = manage.updatePlayback(host.socket, legacyPush('a', { progress: 30_000, progressAt: START - 5 * MINUTE }))
      assert.equal(room.playback.progress, 30_000)
      assert.equal(room.playback.progressAt, START)
      assert.equal(room.serverTime, START)
    })

    it('暂停和调速时按房间自己的时钟结算进度', () => {
      const { manage, host, guest } = createRoom()
      play(manage, host.socket, 'a')
      mock.timers.tick(10_000)
      let { playback } = manage.updatePlayback(guest.socket, { rate: 2 })
      assert.deepEqual([playback.progress, playback.progressAt, playback.rate], [10_000, START + 10_000, 2])
      mock.timers.tick(10_000)
      playback = manage.updatePlayback(guest.socket, { playing: false }).playback
      assert.deepEqual([playback.progress, playback.playing], [30_000, false])
      mock.timers.tick(10_000)
      playback = manage.updatePlayback(guest.socket, { playing: true }).playback
      assert.deepEqual([playback.progress, playback.progressAt], [30_000, START + 30_000])
    })

    it('换歌后等第一台设备出声才起表', () => {
      const { manage, host, guest } = createRoom()
      let { playback } = manage.updatePlayback(host.socket, { start: true, currentMusic: song('a'), currentIndex: -1, playing: true, progress: 0 })
      assert.equal(playback.waiting, true)
      const { songVersion } = playback
      mock.timers.tick(3_000)
      assert.equal(manage.getCurrentRoom(guest.socket)?.playback.progress, 0)

      playback = manage.updatePlayback(guest.socket, { started: true, progress: 200, duration: 200_000, ifSongVersion: songVersion }).playback
      assert.deepEqual([playback.waiting, playback.progress, playback.progressAt, playback.duration], [false, 200, START + 3_000, 200_000])
      const { version } = playback

      // 第二台设备晚一秒出声，不能把表拨回去
      mock.timers.tick(1_000)
      playback = manage.updatePlayback(host.socket, { started: true, progress: 0, ifSongVersion: songVersion }).playback
      assert.deepEqual([playback.version, playback.progress, playback.progressAt], [version, 200, START + 3_000])
    })

    it('等待出声时暂停或拖动，不会丢掉选好的位置', () => {
      const { manage, host, guest } = createRoom()
      const drag = () => {
        manage.updatePlayback(host.socket, { start: true, currentMusic: song('a'), playing: true, progress: 0 })
        mock.timers.tick(2_000)
        const { playback } = manage.updatePlayback(host.socket, { progress: 60_000, playing: true })
        assert.deepEqual([playback.waiting, playback.progress], [true, 60_000])
        mock.timers.tick(2_000)
        return playback
      }
      drag()
      let { playback } = manage.updatePlayback(host.socket, { playing: false })
      assert.deepEqual([playback.waiting, playback.playing, playback.progress], [false, false, 60_000])

      // 对方出声时还没收到拖动，报告的是歌曲开头
      const { songVersion } = drag()
      playback = manage.updatePlayback(guest.socket, { started: true, progress: 300, duration: 200_000, ifSongVersion: songVersion }).playback
      assert.deepEqual([playback.waiting, playback.progress, playback.duration], [false, 60_000, 200_000])
    })

    it('没有歌曲时不会处于播放状态', () => {
      const { manage, host } = createRoom()
      assert.equal(manage.updatePlayback(host.socket, { playing: true }).playback.playing, false)
      play(manage, host.socket, 'a')
      const { playback } = manage.updatePlayback(host.socket, legacyPush('a', { currentMusic: null, playing: true }))
      assert.deepEqual([playback.currentMusic, playback.playing, playback.progress, playback.duration], [null, false, 0, null])
    })

    it('不接受无效的数字', () => {
      const { manage, host } = createRoom()
      play(manage, host.socket, 'a')
      mock.timers.tick(5_000)
      const { playback } = manage.updatePlayback(host.socket, { progress: null as unknown as number, rate: 0, playing: true })
      assert.deepEqual([playback.progress, playback.rate], [5_000, 1])
    })
  })

  describe('换歌', () => {
    it('房间已经换歌后，基于上一首的更新不再生效', () => {
      const { manage, host, guest } = createRoom()
      const { songVersion } = play(manage, host.socket, 'a').playback
      manage.updatePlayback(host.socket, { start: true, currentMusic: song('b'), playing: true, progress: 0, ifSongVersion: songVersion })
      for (const input of [
        { start: true, currentMusic: song('c'), playing: true, progress: 0, ifSongVersion: songVersion },
        { playing: false, progress: 239_000, ifSongVersion: songVersion },
        { started: true, progress: 100, ifSongVersion: songVersion },
        { nextMusic: song('d'), ifSongVersion: songVersion },
      ]) {
        const { playback } = manage.updatePlayback(guest.socket, input)
        assert.deepEqual([playback.currentMusic?.id, playback.playing, playback.waiting, playback.nextMusic], ['b', true, true, null])
        assert.equal(playback.songVersion, songVersion + 1)
      }
    })

    it('自动换歌只在这期间没人操作过时生效', () => {
      const { manage, host, guest } = createRoom()
      const { version } = play(manage, host.socket, 'a').playback
      const next = { start: true, currentMusic: song('b'), playing: true, progress: 0 }
      const paused = manage.updatePlayback(guest.socket, { playing: false }).playback
      const ignored = manage.updatePlayback(host.socket, { ...next, ifVersion: version }).playback
      assert.deepEqual([ignored.currentMusic?.id, ignored.playing, ignored.version], ['a', false, paused.version])
      assert.equal(manage.updatePlayback(host.socket, { ...next, ifVersion: paused.version }).playback.currentMusic?.id, 'b')
    })

    it('单曲循环从头开始也算一次新的播放，旧客户端重复上报不算', () => {
      const { manage, host } = createRoom()
      const { songVersion } = play(manage, host.socket, 'a').playback
      mock.timers.tick(MINUTE)
      assert.equal(manage.updatePlayback(host.socket, legacyPush('a', { progress: MINUTE })).playback.songVersion, songVersion)
      const { playback } = manage.updatePlayback(host.socket, { start: true, currentMusic: song('a'), playing: true, progress: 0, ifSongVersion: songVersion })
      assert.deepEqual([playback.songVersion, playback.progress], [songVersion + 1, 0])
    })

    it('两个旧客户端同时切到下一首时，以先到的为准', async() => {
      const { manage, host, guest } = createRoom()
      manage.updatePlayback(host.socket, legacyPush('a'))
      await settle()
      const release = guest.holdAcks()
      manage.updatePlayback(host.socket, legacyPush('b'))
      assert.equal(manage.updatePlayback(guest.socket, legacyPush('c')).playback.currentMusic?.id, 'b')
      // 确认收到以后再切歌，就是看到新歌之后的决定
      release()
      await settle()
      assert.equal(manage.updatePlayback(guest.socket, legacyPush('c')).playback.currentMusic?.id, 'c')
    })

    it('旧客户端重新连接后，旧连接上还没确认的推送不算数', () => {
      const { manage, connect, host, guest } = createRoom()
      guest.holdAcks()
      manage.updatePlayback(host.socket, legacyPush('a'))
      const again = connect('guest')
      assert.equal(manage.updatePlayback(again.socket, legacyPush('b')).playback.currentMusic?.id, 'b')
    })

    it('新客户端由用户点歌，不受未确认的推送影响', () => {
      const { manage, host, guest } = createRoom()
      guest.holdAcks()
      play(manage, host.socket, 'a')
      const { playback } = manage.updatePlayback(guest.socket, { start: true, currentMusic: song('b'), playing: true, progress: 0 })
      assert.equal(playback.currentMusic?.id, 'b')
    })

    it('记下谁的播放列表在接着放：队列里的歌只是插播', () => {
      const { manage, host, guest } = createRoom()
      assert.equal(play(manage, host.socket, 'a').playback.leaderClientId, 'host')
      manage.appendQueue(guest.socket, [{ musicInfo: song('q1') }])
      let { playback } = manage.updatePlayback(guest.socket, { start: true, currentMusic: song('q1'), currentIndex: 0, playing: true, progress: 0 })
      assert.equal(playback.leaderClientId, 'host')
      playback = manage.updatePlayback(guest.socket, { start: true, currentMusic: song('b'), currentIndex: -1, playing: true, progress: 0 }).playback
      assert.equal(playback.leaderClientId, 'guest')
      // 别人替列表的主人换到他的下一首，之后仍由他接着放
      manage.updatePlayback(guest.socket, { nextMusic: song('c') })
      playback = manage.updatePlayback(host.socket, { start: true, currentMusic: song('c'), playing: true, progress: 0 }).playback
      assert.deepEqual([playback.leaderClientId, playback.nextMusic], ['guest', null])
      manage.leaveRoom(guest.socket)
      assert.equal(manage.getCurrentRoom(host.socket)?.playback.leaderClientId, null)
    })

    it('下一首只在这一次播放内有效，告知下一首不算播放变化', () => {
      const { manage, host, guest } = createRoom()
      const { version, songVersion } = play(manage, host.socket, 'a').playback
      let { playback } = manage.updatePlayback(host.socket, { nextMusic: song('b'), ifSongVersion: songVersion })
      assert.deepEqual([playback.nextMusic?.id, playback.version], ['b', version])
      assert.equal(guest.last()?.room?.playback.nextMusic?.id, 'b')
      playback = manage.updatePlayback(guest.socket, { start: true, currentMusic: song('b'), playing: true, progress: 0 }).playback
      assert.equal(playback.nextMusic, null)
    })

    it('下一首由列表的主人告知，中途改成仅房主可控也一样', () => {
      const { manage, host, guest } = createRoom()
      const { songVersion } = play(manage, guest.socket, 'a').playback
      manage.updateRoom(host.socket, { controlMode: 'host' })
      let { playback } = manage.updatePlayback(guest.socket, { nextMusic: song('b'), playing: false, ifSongVersion: songVersion })
      assert.deepEqual([playback.nextMusic?.id, playback.playing], ['b', true], '只是告知，不能顺便操作房间')
      playback = manage.updatePlayback(host.socket, { start: true, currentMusic: song('b'), playing: true, progress: 0 }).playback
      assert.equal(playback.leaderClientId, 'guest')
      // 房主从自己的列表里选了歌，就不再听成员的
      play(manage, host.socket, 'x')
      playback = manage.updatePlayback(guest.socket, { nextMusic: song('c') }).playback
      assert.deepEqual([playback.leaderClientId, playback.nextMusic], ['host', null])
    })
  })

  describe('共享队列', () => {
    const setup = (ids: string[]) => {
      const context = createRoom()
      const { manage, host } = context
      play(manage, host.socket, 'own')
      mock.timers.tick(MINUTE)
      const room = manage.appendQueue(host.socket, ids.map(id => ({ musicInfo: song(id) })))
      /** 切到队列里的第几首 */
      const select = (index: number) => {
        const { queue } = manage.getCurrentRoom(host.socket)!.playback
        return manage.updatePlayback(host.socket, { start: true, currentMusic: queue[index].musicInfo, currentIndex: index, playing: true, progress: 0 })
      }
      return { ...context, room, select }
    }

    it('增删和排序都不打断正在放的歌', () => {
      const { manage, host, guest, select } = setup(['a', 'b', 'c'])
      select(0)
      const { playback: before } = manage.updatePlayback(host.socket, { started: true, progress: 0 })
      mock.timers.tick(MINUTE)
      const queued = manage.appendQueue(guest.socket, [{ musicInfo: song('d') }]).playback
      const rooms = [
        manage.getCurrentRoom(host.socket)!,
        manage.removeQueueItems(guest.socket, [queued.queue[1].id]),
        manage.moveQueueItem(guest.socket, { id: queued.queue[3].id, position: 0 }),
      ]
      for (const { playback } of rooms) {
        assert.equal(playback.currentMusic?.id, 'a')
        assert.deepEqual(
          [playback.version, playback.songVersion, playback.progress, playback.progressAt, playback.playing, playback.operator?.clientId],
          [before.version, before.songVersion, before.progress, before.progressAt, true, 'host'])
      }
      const room = rooms[2]
      assert.deepEqual([songIds(room), room.playback.currentIndex, room.playback.nextIndex], [['d', 'a', 'c'], 1, 2])
    })

    it('加入第二首歌时，留在房间正在放的歌上', () => {
      const { room } = setup(['a'])
      assert.deepEqual([room.playback.currentMusic?.id, room.playback.currentIndex, room.playback.nextIndex], ['own', -1, 0])
    })

    it('放完队列后回到自己的列表，不再从第一首重来；新加的歌接着放', () => {
      const { manage, host, select } = setup(['a', 'b'])
      assert.equal(select(0).playback.nextIndex, 1)
      assert.equal(select(1).playback.nextIndex, -1)
      assert.equal(play(manage, host.socket, 'own2').playback.nextIndex, -1)
      const { playback } = manage.appendQueue(host.socket, [{ musicInfo: song('c') }])
      assert.deepEqual([playback.currentMusic?.id, playback.nextIndex], ['own2', 2])
    })

    it('把正在放的歌加入队列，当作队列里正在放的这首', () => {
      const { manage, host, room } = setup(['own'])
      assert.deepEqual([room.playback.currentIndex, room.playback.nextIndex], [0, -1])
      // 前面还有没放的歌时，不能跳过它们
      play(manage, host.socket, 'x')
      manage.appendQueue(host.socket, [{ musicInfo: song('a') }])
      const { playback } = manage.appendQueue(host.socket, [{ musicInfo: song('x') }])
      assert.deepEqual([playback.currentIndex, playback.nextIndex], [-1, 1])
    })

    it('移除正在放的歌只是把它移出队列，接下来放它后面那首', () => {
      const { manage, host, select } = setup(['a', 'b', 'c'])
      const { queue } = select(1).playback
      const { playback } = manage.removeQueueItems(host.socket, [queue[1].id])
      assert.deepEqual([playback.currentMusic?.id, playback.playing, playback.currentIndex, playback.nextIndex], ['b', true, -1, 1])
      assert.equal(playback.queue[playback.nextIndex].musicInfo.id, 'c')
    })

    it('正在放的歌不在队列里时，移除别的歌不会让房间没有歌', () => {
      const { manage, host, room } = setup(['a', 'b'])
      const { playback } = manage.removeQueueItems(host.socket, [room.playback.queue[0].id])
      assert.deepEqual([playback.currentMusic?.id, playback.nextIndex, playback.queue[0].musicInfo.id], ['own', 0, 'b'])
    })

    it('正在放的歌不在队列里时，排序后仍接着放没放过的歌', () => {
      const { manage, host, select } = setup(['a', 'b', 'c'])
      const { queue } = select(0).playback
      play(manage, host.socket, 'own2')
      // 已放过的 a 挪到最后就是想再听一次；没放的 c 挪到最前面，仍是没放过
      let { playback } = manage.moveQueueItem(host.socket, { id: queue[0].id, position: 2 })
      assert.deepEqual([playback.queue.map(item => item.musicInfo.id), playback.nextIndex], [['b', 'c', 'a'], 0])
      playback = manage.moveQueueItem(host.socket, { id: queue[2].id, position: 0 }).playback
      assert.deepEqual([playback.queue.map(item => item.musicInfo.id), playback.nextIndex], [['c', 'b', 'a'], 0])
    })

    it('清空队列后歌曲照常放完', () => {
      const { manage, host, select } = setup(['a', 'b'])
      select(0)
      const { playback } = manage.setQueue(host.socket, [])
      assert.deepEqual([playback.currentMusic?.id, playback.playing, playback.currentIndex, playback.nextIndex], ['a', true, -1, -1])
    })

    it('替换队列时，仍在新队列里的当前歌曲跟着走', () => {
      const { manage, host, select } = setup(['a', 'b'])
      const { queue } = select(0).playback
      const { playback } = manage.setQueue(host.socket, [{ musicInfo: song('x') }, { id: queue[0].id, musicInfo: queue[0].musicInfo }, { musicInfo: song('y') }])
      assert.deepEqual([playback.currentIndex, playback.nextIndex], [1, 2])
    })

    it('房间里没有歌时，加入的第一首直接开始放', () => {
      const { manage, guest } = createRoom()
      const { playback } = manage.appendQueue(guest.socket, [{ musicInfo: song('a') }, { musicInfo: song('b') }])
      assert.deepEqual([playback.currentMusic?.id, playback.currentIndex, playback.nextIndex, playback.playing, playback.waiting], ['a', 0, 1, true, true])
      assert.equal(playback.operator?.clientId, 'guest')
    })

    it('位置过时时按歌曲重新定位，不会选错歌', () => {
      const { manage, host, guest, room } = setup(['a', 'b', 'c'])
      manage.removeQueueItems(guest.socket, [room.playback.queue[0].id])
      let { playback } = manage.updatePlayback(host.socket, { start: true, currentMusic: song('b'), currentIndex: 1, playing: true, progress: 0 })
      assert.deepEqual([playback.currentMusic?.id, playback.currentIndex, playback.nextIndex], ['b', 0, 1])
      playback = manage.updatePlayback(host.socket, { start: true, currentMusic: song('gone'), currentIndex: 5, playing: true, progress: 0 }).playback
      assert.deepEqual([playback.currentMusic?.id, playback.currentIndex, playback.nextIndex], ['gone', -1, 1])
    })

    it('同一首歌在队列里出现两次时，旧客户端上报的位置不会让队列倒回去', () => {
      const { manage, host, select } = setup(['a', 'b', 'a', 'c'])
      select(2)
      const { playback } = manage.updatePlayback(host.socket, legacyPush('a', { currentIndex: 0, progress: 1_000 }))
      assert.deepEqual([playback.currentIndex, playback.nextIndex], [2, 3])
    })

    it('只给位置就是播放队列里的那一首，越界时报错且不改动房间', () => {
      const { manage, host } = setup(['a', 'b'])
      const before = manage.getCurrentRoom(host.socket)
      assert.throws(() => manage.updatePlayback(host.socket, { playing: false, currentIndex: 2 }), /currentIndex out of range/)
      assert.deepEqual(manage.getCurrentRoom(host.socket), before)
      const { playback } = manage.updatePlayback(host.socket, { currentIndex: 1, playing: true, progress: 0 })
      assert.deepEqual([playback.currentMusic?.id, playback.currentIndex], ['b', 1])
    })

    it('队列有上限：先挪走放过的歌，再多就拒绝', () => {
      const { manage, host, select } = setup(Array.from({ length: 499 }, (_, index) => `s${index}`))
      select(10)
      let room = manage.appendQueue(host.socket, Array.from({ length: 5 }, (_, index) => ({ musicInfo: song(`n${index}`) })))
      assert.equal(room.playback.queue.length, 500)
      assert.deepEqual([songIds(room)[0], room.playback.queue[room.playback.currentIndex].musicInfo.id], ['s4', 's10'])
      assert.throws(() => manage.appendQueue(host.socket, Array.from({ length: 7 }, (_, index) => ({ musicInfo: song(`m${index}`) }))), /queue is full/)
      room = manage.getCurrentRoom(host.socket)!
      assert.deepEqual([room.playback.queue.length, songIds(room)[0]], [500, 's4'])
    })

    it('不接受缺少标识的歌曲', () => {
      const { manage, host } = setup([])
      for (const musicInfo of [null, {}, { id: 'a' }, { source: 'kw', id: 1 }]) {
        assert.throws(() => manage.appendQueue(host.socket, [{ musicInfo: musicInfo as unknown as LX.Music.MusicInfo }]), /invalid music info/)
      }
      assert.throws(() => manage.updatePlayback(host.socket, { start: true, currentMusic: {} as unknown as LX.Music.MusicInfo }), /invalid music info/)
      assert.equal(manage.getCurrentRoom(host.socket)?.playback.currentMusic?.id, 'own')
    })
  })

  describe('成员', () => {
    it('没有取名的房间用房主的名字', () => {
      const { manage, connect, room } = createRoom()
      assert.equal(room.name, '小明的房间')
      assert.equal(manage.createRoom(connect('phone', { deviceName: 'Pixel 9' }).socket).name, 'Pixel 9 的房间')
    })

    it('没填昵称时显示设备名，点歌人用房间里的昵称', () => {
      const { manage, connect, room, guest } = createRoom()
      const other = connect('other', { deviceName: '客厅电脑' })
      mock.timers.tick(1)
      const joined = manage.joinRoom(other.socket, { roomCode: room.roomCode, displayName: '  ' })
      assert.deepEqual(joined.members.map(member => member.displayName), ['小明', '小红', '客厅电脑'])
      const { playback } = manage.appendQueue(guest.socket, [{ musicInfo: song('a') }])
      assert.equal(playback.queue[0].requestedBy.displayName, '小红')
      assert.equal(playback.operator?.displayName, '小红')
    })

    it('心跳没有带来变化时不打扰其他成员', () => {
      const { manage, host, guest } = createRoom()
      const [count, { revision }] = [guest.received.length, manage.getCurrentRoom(host.socket)!]
      mock.timers.tick(20_000)
      // 没有参数的请求经过 JSON 以后，收到的是 null
      assert.equal(manage.ping(host.socket, null as unknown as undefined)?.revision, revision)
      assert.equal(manage.ping(host.socket, { displayName: '小明' })?.revision, revision)
      assert.equal(guest.received.length, count)
      assert.equal(manage.ping(host.socket, { isLoading: true })?.revision, revision + 1)
      assert.equal(guest.received.length, count + 1)
    })

    it('放不出这首歌、暂时没有跟着放的成员会标出来', () => {
      const { manage, host, guest } = createRoom()
      const { songVersion } = play(manage, host.socket, 'a').playback
      const member = () => host.last()?.room?.members.find(member => member.clientId === 'guest')
      manage.updateMember(guest.socket, { failedSongVersion: songVersion })
      assert.equal(member()?.failedSongVersion, songVersion)
      manage.ping(guest.socket, { isAway: true })
      assert.equal(member()?.isAway, true)
      const { revision } = manage.ping(guest.socket, { isAway: false })!
      assert.equal(member()?.isAway, false)
      assert.equal(manage.ping(guest.socket, { isAway: false, failedSongVersion: songVersion })?.revision, revision)
    })

    it('重连后旧连接才关闭，不会把人标成离线', () => {
      const { manage, connect, guest, host } = createRoom()
      const reconnected = connect('guest')
      guest.disconnect()
      assert.equal(manage.getCurrentRoom(host.socket)?.members[1].isOnline, true)
      reconnected.disconnect()
      assert.equal(manage.getCurrentRoom(host.socket)?.members[1].isOnline, false)
    })

    it('房主退出时交给在线的成员', () => {
      const { manage, connect, host, guest, room } = createRoom()
      const other = connect('other')
      manage.joinRoom(other.socket, { roomCode: room.roomCode })
      guest.disconnect()
      manage.leaveRoom(host.socket)
      const left = manage.getCurrentRoom(other.socket)!
      assert.equal(left.ownerClientId, 'other')
      assert.deepEqual(left.members.map(member => member.isHost), [false, true])
    })

    it('房主离线超过一分钟，由在线的成员接替；短暂断线不换人', () => {
      const { manage, host, guest } = createRoom()
      host.disconnect()
      mock.timers.tick(MINUTE - 1)
      assert.equal(manage.ping(guest.socket)?.ownerClientId, 'host')
      mock.timers.tick(1)
      assert.equal(manage.ping(guest.socket)?.ownerClientId, 'guest')
      assert.equal(guest.last()?.reason, 'owner_transferred')
    })

    it('再次加入同一个房间就是要重新开始听', () => {
      const { manage, guest, room } = createRoom()
      manage.ping(guest.socket, { isAway: true, failedSongVersion: 1 })
      const { members } = manage.joinRoom(guest.socket, { roomCode: room.roomCode })
      const member = members.find(({ clientId }) => clientId == 'guest')!
      assert.deepEqual([!!member.isAway, member.failedSongVersion, member.displayName], [false, undefined, '小红'])
    })

    it('不能把房主交给离线的成员', () => {
      const { manage, host, guest } = createRoom()
      guest.disconnect()
      assert.throws(() => manage.transferOwner(host.socket, 'guest'), /target member is offline/)
      assert.equal(manage.getCurrentRoom(host.socket)?.ownerClientId, 'host')
    })

    it('房间满了以后，离线超过一分钟的成员让出位置', () => {
      const { manage, connect, guest, room } = createRoom({ maxMembers: 2 })
      const other = connect('other')
      guest.disconnect()
      assert.throws(() => manage.joinRoom(other.socket, { roomCode: room.roomCode }), /room is full/)
      mock.timers.tick(MINUTE)
      const joined = manage.joinRoom(other.socket, { roomCode: room.roomCode })
      assert.deepEqual(joined.members.map(member => member.clientId), ['host', 'other'])
      assert.equal(manage.syncSocket(connect('guest').socket), null)
    })

    it('最后一个在线的成员退出后，房间照样按时释放', () => {
      const { manage, connect, host, guest, room } = createRoom()
      guest.disconnect()
      manage.leaveRoom(host.socket)
      mock.timers.tick(5 * MINUTE)
      assert.equal(manage.getRoomSummary({ roomCode: room.roomCode }), null)
      assert.equal(manage.syncSocket(connect('guest').socket), null)
    })

    it('有人回来，房间就不再释放', () => {
      const { manage, connect, host, guest, room } = createRoom()
      guest.disconnect()
      host.disconnect()
      mock.timers.tick(4 * MINUTE)
      connect('guest')
      mock.timers.tick(4 * MINUTE)
      assert.ok(manage.getRoomSummary({ roomCode: room.roomCode }))
    })
  })

  describe('房间设置', () => {
    it('校验失败时不改动任何东西，也不会让人离开原来的房间', () => {
      const { manage, connect, host, guest, room } = createRoom({ maxMembers: 3 })
      const other = connect('other')
      const own = manage.createRoom(other.socket, { maxMembers: 2 })
      assert.throws(() => manage.createRoom(other.socket, { roomCode: '!' }), /roomCode must be/)
      assert.throws(() => manage.joinRoom(other.socket, { roomCode: room.roomCode, password: 'x', displayName: 1 as unknown as string }), /invalid text/)
      manage.updateRoom(host.socket, { maxMembers: 2 })
      assert.throws(() => manage.joinRoom(other.socket, { roomCode: room.roomCode }), /room is full/)
      assert.equal(manage.getCurrentRoom(other.socket)?.roomId, own.roomId)

      const before = manage.getCurrentRoom(host.socket)
      assert.throws(() => manage.updateRoom(host.socket, { name: '新名字', controlMode: 'none' as 'all' }), /invalid control mode/)
      assert.throws(() => manage.updateRoom(guest.socket, { name: '新名字' }), /only host/)
      assert.deepEqual(manage.getCurrentRoom(host.socket), before)
    })

    it('最大人数不能小于现有成员数，出错时名称和密码都不变', () => {
      const { manage, connect, host, room } = createRoom()
      manage.joinRoom(connect('other').socket, { roomCode: room.roomCode })
      assert.throws(() => manage.updateRoom(host.socket, { name: '新名字', password: '1', maxMembers: 2 }), /maxMembers/)
      const { name, settings } = manage.getCurrentRoom(host.socket)!
      assert.deepEqual([name, settings.hasPassword, settings.maxMembers], [room.name, false, 8])
    })

    it('仅房主可控时，其他成员不能改播放和队列，但可以报告出声', () => {
      const { manage, host, guest } = createRoom({ controlMode: 'host' })
      const { songVersion } = manage.updatePlayback(host.socket, { start: true, currentMusic: song('a'), playing: true, progress: 0 }).playback
      assert.throws(() => manage.updatePlayback(guest.socket, { playing: false }), /only host/)
      assert.throws(() => manage.appendQueue(guest.socket, [{ musicInfo: song('b') }]), /only host/)
      const { playback } = manage.updatePlayback(guest.socket, { started: true, progress: 100, ifSongVersion: songVersion })
      assert.equal(playback.waiting, false)
    })

    it('自动生成的房间号不含容易看错的字符', () => {
      const { manage, connect } = createServer()
      const { socket } = connect('host')
      for (let i = 0; i < 50; i++) assert.match(manage.createRoom(socket).roomCode, /^[A-HJ-NP-Z2-9]{6}$/)
    })
  })

  it('每次变化都递增 revision，推送和返回的是同一份状态', () => {
    const { manage, host, guest } = createRoom()
    let revision = manage.getCurrentRoom(host.socket)!.revision
    for (const change of [
      () => play(manage, host.socket, 'a'),
      () => manage.appendQueue(guest.socket, [{ musicInfo: song('b') }]),
      () => manage.updateMember(guest.socket, { isReady: true }),
      () => manage.transferOwner(host.socket, 'guest'),
    ]) {
      const room = change()
      assert.ok(room.revision > revision)
      revision = room.revision
      assert.deepEqual(host.last()?.room, room)
      assert.deepEqual(guest.last()?.room, room)
    }
  })

  it('房主移除成员或解散房间后，对方收到空房间', () => {
    const { manage, host, guest, room } = createRoom()
    const { roomId } = room
    manage.removeMember(host.socket, 'guest')
    assert.deepEqual(guest.last(), { reason: 'member_removed', room: null, roomId })
    manage.joinRoom(guest.socket, { roomCode: room.roomCode })
    manage.dismissRoom(host.socket)
    assert.deepEqual(guest.last(), { reason: 'room_dismissed', room: null, roomId })
  })
})

it('连接同步期间房间有变化，同步完会补发最新状态', async() => {
  const calls: Array<[string, number | null | undefined]> = []
  let onFinished = () => {}
  const connect = (clientId: string) => ({
    keyInfo: { clientId, deviceName: clientId },
    userInfo: { name: 'user' },
    moduleReadys: { party: false },
    onClose() {},
    remoteQueueParty: {
      async party_sync_set_room_state(room: LX.Party.RoomSnapshot | null) { calls.push(['set', room?.revision]) },
      async party_sync_finished() { onFinished() },
      async onPartySyncAction({ data }: LX.Sync.Party.NotifyAction) { calls.push([data.reason, data.room?.revision]) },
    },
  }) as unknown as LX.Socket
  const host = connect('sync-host')
  const guest = connect('sync-guest')
  const { roomCode } = partyManage.createRoom(host, { controlMode: 'all' })
  const { revision } = partyManage.joinRoom(guest, { roomCode })

  await sync(guest)
  assert.deepEqual(calls, [['set', revision]])

  calls.length = 0
  onFinished = () => { partyManage.appendQueue(host, [{ musicInfo: song('a') }]) }
  await sync(guest)
  assert.deepEqual(calls, [['set', revision], ['initial_sync', revision + 1]])
  partyManage.dismissRoom(host)
})
