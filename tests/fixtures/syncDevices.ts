// 按两个客户端的规则收发歌单和屏蔽规则的设备。消息经过真正的 message2call 和 JSON，先后和真实连接一样
import { createMsg2call } from 'message2call'
import { toMD5 } from '../../src/utils'
import { type sync as serverSync } from '../../src/server/sync/sync'
import { type callObj as serverHandler } from '../../src/modules'

type ListData = LX.Sync.List.ListData
type ListAction = LX.Sync.List.ActionList
type DislikeAction = LX.Sync.Dislike.ActionList
type Song = LX.Music.MusicInfo

const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value))
const turn = async() => new Promise<void>(resolve => { setImmediate(resolve) })

const songsOf = (lists: ListData, id: string): Song[] | undefined => {
  if (id == 'default') return lists.defaultList
  if (id == 'love') return lists.loveList
  return lists.userList.find(list => list.id == id)?.list
}
const removeSongs = (songs: Song[] | undefined, ids: string[]) => {
  songs?.splice(0, songs.length, ...songs.filter(song => !ids.includes(song?.id)))
}
const addSongs = (songs: Song[] | undefined, infos: Song[], type: LX.AddMusicLocationType) => {
  if (!songs) return
  const known = new Set(songs.map(song => song?.id))
  const added = infos.filter(info => !known.has(info?.id))
  songs.splice(type == 'top' ? 0 : songs.length, 0, ...added)
}
/** 旧版客户端找不到要移动的歌曲时会存成空的，这里也一样 */
const moveTo = <T extends { id: string }>(items: T[], position: number, ids: string[]) => {
  const moved = ids.map(id => items.find(item => item.id == id)!)
  const rest = items.filter(item => !ids.includes(item.id))
  rest.splice(Math.min(position, rest.length), 0, ...moved)
  items.splice(0, items.length, ...rest)
}
export const applyListAction = (lists: ListData, message: ListAction) => {
  const { action, data } = clone(message)
  switch (action) {
    case 'list_data_overwrite':
      Object.assign(lists, data)
      break
    case 'list_create':
      for (const info of data.listInfos) {
        if (lists.userList.some(list => list.id == info.id)) continue
        const position = data.position < 0 ? lists.userList.length : data.position
        lists.userList.splice(position, 0, { ...info, list: [] })
      }
      break
    case 'list_remove':
      lists.userList = lists.userList.filter(list => !data.includes(list.id))
      break
    case 'list_update':
      for (const info of data) Object.assign(lists.userList.find(list => list.id == info.id) ?? {}, info)
      break
    case 'list_update_position':
      moveTo(lists.userList, data.position, data.ids)
      for (const id of data.ids) lists.userList.find(list => list.id == id)!.locationUpdateTime = Date.now()
      break
    case 'list_music_add':
      addSongs(songsOf(lists, data.id), data.musicInfos, data.addMusicLocationType)
      break
    case 'list_music_move':
      removeSongs(songsOf(lists, data.fromId), data.musicInfos.map(info => info?.id))
      addSongs(songsOf(lists, data.toId), data.musicInfos, data.addMusicLocationType)
      break
    case 'list_music_remove':
      removeSongs(songsOf(lists, data.listId), data.ids)
      break
    case 'list_music_update':
      for (const { id, musicInfo } of data) Object.assign(songsOf(lists, id)?.find(song => song && song.id == musicInfo?.id) ?? {}, musicInfo)
      break
    case 'list_music_update_position':
      moveTo(songsOf(lists, data.listId) ?? [], data.position, data.ids)
      break
    case 'list_music_overwrite': {
      const songs = songsOf(lists, data.listId)
      songs?.splice(0, songs.length, ...data.musicInfos)
      break
    }
    case 'list_music_clear':
      for (const id of data) songsOf(lists, id)?.splice(0)
      break
  }
}

interface Link {
  ready: { list: boolean, dislike: boolean }
  list: LX.Sync.ServerSyncListActions
  dislike: LX.Sync.ServerSyncDislikeActions
  socket: LX.Socket
  close: () => void
}

export class SyncServer {
  readonly clients = new Set<LX.Socket>()
  readonly sync: typeof serverSync
  readonly callObj: typeof serverHandler
  /** 还没有处理完的操作 */
  pending = 0
  /** 还在路上的消息 */
  readonly channels = new Set<{ isBusy: () => boolean }>()

  constructor(modules: { sync: typeof serverSync, callObj: typeof serverHandler }) {
    this.sync = modules.sync
    this.callObj = modules.callObj
  }

  /** 等所有设备都同步完，没有消息在路上 */
  async settle() {
    for (let quiet = 0, tries = 0; quiet < 4; tries++) {
      if (tries > 1500) throw new Error('the sync did not finish')
      await new Promise(resolve => { setTimeout(resolve, 1) })
      quiet = this.pending || [...this.channels].some(channel => channel.isBusy()) ? 0 : quiet + 1
    }
  }

  async track<T>(task: Promise<T>) {
    this.pending++
    try {
      return await task
    } finally {
      this.pending--
    }
  }
}

export class SyncDevice {
  lists: ListData
  rules = ''
  mode: LX.Sync.List.SyncMode = 'merge_local_remote'
  link: Link | null = null
  closeCode: number | null = null
  /** 服务端发来的请求，按收到的顺序 */
  readonly calls: Array<{ name: string, data: any }> = []
  private readonly hooks = new Map<string, () => unknown>()
  private readonly refusals = new Set<string>()
  private isHolding = false
  private deliverHeld = () => {}

  constructor(readonly server: SyncServer, readonly userName: string, readonly id: string, lists?: Partial<ListData>) {
    this.lists = clone({ defaultList: [], loveList: [], userList: [], ...lists })
  }

  /** 下次处理这个请求时，在得出结果以后、回复到达服务端之前要做的事 */
  during(name: string, hook: () => unknown) {
    this.hooks.set(name, hook)
  }

  /** 下次收到这个请求时处理失败，什么也没有改 */
  refuse(name: string) {
    this.refusals.add(name)
  }

  /** 接下来发给服务端的这么多条消息一起到达，服务端忙的时候会这样 */
  together = 1

  /** 服务端发来的消息先停在路上 */
  hold() { this.isHolding = true }
  release() {
    this.isHolding = false
    this.deliverHeld()
  }

  private handler() {
    const handler = {
      getEnabledFeatures: () => ({ list: { skipSnapshot: false }, dislike: { skipSnapshot: false } }),
      finished: () => {},
      list_sync_get_md5: () => toMD5(JSON.stringify(this.lists)),
      list_sync_get_sync_mode: () => this.mode,
      list_sync_get_list_data: () => this.lists,
      list_sync_set_list_data: (data: ListData) => { applyListAction(this.lists, { action: 'list_data_overwrite', data }) },
      list_sync_finished: () => { this.link!.ready.list = true },
      onListSyncAction: (action: ListAction) => { if (this.link!.ready.list) applyListAction(this.lists, action) },
      dislike_sync_get_md5: () => toMD5(this.rules.trim()),
      dislike_sync_get_sync_mode: () => this.mode,
      dislike_sync_get_list_data: () => this.rules,
      dislike_sync_set_list_data: (rules: string) => { this.rules = rules },
      dislike_sync_finished: () => { this.link!.ready.dislike = true },
      onDislikeSyncAction: (action: DislikeAction) => { if (this.link!.ready.dislike) this.applyDislikeAction(action) },
    }
    return Object.fromEntries(Object.entries(handler).map(([name, run]) => [name, async(...args: any[]) => {
      this.calls.push({ name, data: args[0] })
      if (this.refusals.delete(name)) throw new Error('database error')
      const result = clone((run as (...args: any[]) => unknown)(...args))
      const hook = this.hooks.get(name)
      this.hooks.delete(name)
      await hook?.()
      return result
    }]))
  }

  private applyDislikeAction(action: DislikeAction) {
    if (action.action == 'dislike_data_overwrite') this.rules = action.data
    else if (action.action == 'dislike_music_clear') this.rules = ''
    else this.rules = [...new Set([...this.rules.split('\n'), ...action.data.map(info => info.name)].filter(rule => rule))].join('\n')
  }

  /** 连接并等同步结束，和 server.ts 里的顺序一样 */
  async connect() {
    if (this.link) throw new Error('already connected')
    const { server } = this
    let isOpen = true
    const closers: Array<(error: Error) => unknown> = []
    const createChannel = (to: () => { message: (data: any) => void }, isHeld: (count: number) => boolean, take: () => number) => {
      const messages: Array<string | (() => void)> = []
      let isRunning = false
      let isEnded = false
      const channel = {
        isBusy: () => isRunning,
        async run() {
          if (isRunning) return
          isRunning = true
          while (messages.length && !isHeld(messages.length) && isOpen) {
            await turn()
            if (!isOpen) break
            for (const message of messages.splice(0, take())) {
              if (typeof message == 'string') to().message(JSON.parse(message))
              else message()
            }
          }
          isRunning = false
        },
        send(value: object) {
          if (!isOpen || isEnded) {
            if ('path' in value) throw new Error('disconnected')
            return
          }
          messages.push(JSON.stringify(value))
          void channel.run()
        },
        /** 不再发新的，已经发出去的都到达以后通知对方 */
        end(notify: () => void) {
          isEnded = true
          messages.push(notify)
          void channel.run()
        },
      }
      server.channels.add(channel)
      return channel
    }
    const toDevice = createChannel(() => deviceRpc, () => this.isHolding, () => 1)
    const toServer = createChannel(() => serverRpc, count => count < this.together, () => {
      const count = this.together
      this.together = 1
      return count
    })
    this.deliverHeld = () => { void toDevice.run() }
    const socket: any = {
      readyState: 1,
      isReady: false,
      keyInfo: { clientId: this.id, deviceName: this.id },
      userInfo: { name: this.userName },
      feature: { list: false, listProfile: false, dislike: false, party: false, listeningTime: false },
      moduleReadys: { list: false, listProfile: false, dislike: false, party: false, listeningTime: false },
      onClose(handler: (error: Error) => unknown) {
        closers.push(handler)
        return () => { closers.splice(closers.indexOf(handler), 1) }
      },
      broadcast(handler: (client: LX.Socket) => void) { for (const client of server.clients) handler(client) },
      // 断开要一个来回，设备在得知之前发出的仍然会到达
      close: (code: number) => {
        if (socket.readyState != 1) return
        socket.readyState = 2
        this.closeCode = code
        toDevice.end(() => { toServer.end(close) })
      },
    }
    const close = () => {
      if (!isOpen) return
      isOpen = false
      socket.readyState = 3
      server.clients.delete(socket)
      server.channels.delete(toDevice)
      server.channels.delete(toServer)
      if (this.link === link) this.link = null
      for (const handler of closers) void handler(new Error('closed'))
      serverRpc.destroy()
      deviceRpc.destroy()
    }
    const serverRpc: any = createMsg2call<any>({
      funcsObj: server.callObj,
      timeout: 5000,
      onCallBeforeParams: args => [socket, ...args],
      sendMessage: toDevice.send,
    })
    const deviceRpc: any = createMsg2call<any>({ funcsObj: this.handler(), timeout: 5000, sendMessage: toServer.send })
    socket.remote = serverRpc.remote
    socket.remoteQueueList = serverRpc.createQueueRemote('list')
    socket.remoteQueueDislike = serverRpc.createQueueRemote('dislike')
    const link: Link = {
      ready: { list: false, dislike: false },
      list: deviceRpc.createQueueRemote('list'),
      dislike: deviceRpc.createQueueRemote('dislike'),
      socket,
      close,
    }
    this.link = link
    this.closeCode = null
    server.clients.add(socket)
    await server.track(server.sync(socket).then(() => { socket.isReady = true }, () => { socket.close(4100) }))
  }

  disconnect() {
    this.isHolding = false
    this.link?.close()
  }

  async reconnect() {
    this.disconnect()
    await turn()
    await this.connect()
    await this.server.settle()
  }

  /** 在这台设备上修改，同步完成以后才会发给服务端 */
  async edit(action: ListAction) {
    applyListAction(this.lists, action)
    if (this.link?.ready.list) await this.send(this.link.list.onListSyncAction(clone(action)))
  }

  async editRules(action: DislikeAction) {
    this.applyDislikeAction(action)
    if (this.link?.ready.dislike) await this.send(this.link.dislike.onDislikeSyncAction(clone(action)))
  }

  private async send(call: Promise<void>) {
    // 对方的确认也停在路上，等不到
    if (this.isHolding) void call.catch(() => {})
    else await this.server.track(call)
  }
}
