import { randomInt } from 'node:crypto'
import { SYNC_CLOSE_CODE } from '@/constants'

interface InternalRoom {
  roomId: string
  roomCode: string
  name: string
  ownerClientId: string
  password: string | null
  members: Map<string, LX.Party.Member>
  playback: Omit<LX.Party.PlaybackState, 'nextIndex'>
  /** 队列里接下来要放的位置，排在它前面的都放过或跳过了 */
  queueCursor: number
  settings: Omit<LX.Party.RoomSettings, 'hasPassword'>
  createdAt: number
  updatedAt: number
  revision: number
}

const ROOM_CODE_LENGTH = 6
const ROOM_ID_LENGTH = 16
const QUEUE_ITEM_ID_LENGTH = 10
const ROOM_CODE_REGEX = /^[A-Z0-9]{4,12}$/
/** 自动生成的房间号要念给别人听，不用容易混淆的 0/O、1/I */
const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_NAME_LENGTH = 50
const MAX_RATE = 16
const MAX_MEMBERS_LIMIT = 32
const MIN_MEMBERS_LIMIT = 2
/** 每次变化都会把整个队列发给所有成员 */
const MAX_QUEUE_LENGTH = 500
const ROOM_RELEASE_DELAY = 5 * 60 * 1000
/** 离线这么久以后，房主会换人，房间满员时位置会让给新成员 */
const ABSENCE_LIMIT = 60 * 1000
/** 第一台设备出声时报告的位置和房间差这么多，就是还没收到刚才的拖动，毫秒 */
const MAX_START_GAP = 5_000

const parseMusicInfo = (musicInfo: LX.Music.MusicInfo): LX.Music.MusicInfo => {
  if (!musicInfo || typeof musicInfo.id != 'string' || !musicInfo.id || typeof musicInfo.source != 'string' || !musicInfo.source) throw new Error('invalid music info')
  return musicInfo
}

const isSameMusic = (a: LX.Music.MusicInfo | null | undefined, b: LX.Music.MusicInfo | null | undefined) => {
  return !!a && !!b && a.id === b.id && a.source === b.source
}

const randomString = (length: number) => Array.from({ length }, () => ROOM_CODE_CHARS[randomInt(ROOM_CODE_CHARS.length)]).join('')

const normalizeRoomCode = (roomCode: string) => roomCode.trim().toUpperCase()

const parseText = (text?: string | null) => {
  if (text == null) return ''
  if (typeof text != 'string') throw new Error('invalid text')
  return text.trim()
}
const parseName = (name?: string) => parseText(name).slice(0, MAX_NAME_LENGTH)

/** 西文名字和中文之间空一格 */
const getDefaultRoomName = (ownerName: string) => `${ownerName}${/[!-~]$/.test(ownerName) ? ' ' : ''}的房间`

const parseControlMode = (controlMode: LX.Party.RoomControlMode) => {
  if (controlMode != 'host' && controlMode != 'all') throw new Error('invalid control mode')
  return controlMode
}

const parseNumber = (value: number | null | undefined) => Number.isFinite(value) ? value as number : undefined
/** 毫秒数，缺失或无效时为 undefined */
const parseTime = (value: number | null | undefined) => {
  const time = parseNumber(value)
  return time === undefined ? undefined : Math.max(0, Math.trunc(time))
}
const parseRate = (value?: number) => {
  const rate = parseNumber(value)
  return rate !== undefined && rate > 0 && rate <= MAX_RATE ? rate : undefined
}

const createOperator = ({ clientId, userName, deviceName, displayName }: LX.Party.Member): LX.Party.OperatorInfo => ({
  clientId,
  userName,
  deviceName,
  displayName,
})

const createMember = (socket: LX.Socket, displayName: string): LX.Party.Member => {
  const now = Date.now()
  return {
    clientId: socket.keyInfo.clientId,
    userName: socket.userInfo.name,
    deviceName: socket.keyInfo.deviceName,
    // 同一个账号的设备用户名都一样，设备名才分得清
    displayName: displayName || socket.keyInfo.deviceName || socket.userInfo.name,
    isHost: false,
    isOnline: true,
    isReady: false,
    isLoading: false,
    joinedAt: now,
    lastSeenAt: now,
  }
}

const createPlaybackState = (): InternalRoom['playback'] => {
  const now = Date.now()
  return {
    currentMusic: null,
    currentIndex: -1,
    queue: [],
    playing: false,
    progress: 0,
    progressAt: now,
    duration: null,
    rate: 1,
    version: 0,
    updatedAt: now,
    operator: null,
    songVersion: 0,
    waiting: false,
    nextMusic: null,
    leaderClientId: null,
  }
}

/** 房间此刻放到哪里，毫秒 */
const getProgress = ({ playing, waiting, progress, progressAt, rate }: InternalRoom['playback'], now: number) => {
  return playing && !waiting ? Math.trunc(progress + Math.max(0, now - progressAt) * rate) : progress
}

const normalizeMaxMembers = (maxMembers?: number) => {
  const value = Math.trunc(maxMembers ?? 8)
  if (Number.isNaN(value)) return 8
  return Math.max(MIN_MEMBERS_LIMIT, Math.min(MAX_MEMBERS_LIMIT, value))
}

const sortMembers = (members: Iterable<LX.Party.Member>) => {
  return Array.from(members).sort((a, b) => a.joinedAt - b.joinedAt || a.clientId.localeCompare(b.clientId))
}

const isAbsent = (member: LX.Party.Member) => !member.isOnline && Date.now() - member.lastSeenAt >= ABSENCE_LIMIT

export class PartyManage {
  private readonly rooms = new Map<string, InternalRoom>()
  private readonly roomCodeMap = new Map<string, string>()
  private readonly memberRoomMap = new Map<string, string>()
  private readonly releaseTimers = new Map<string, NodeJS.Timeout>()
  /** 各设备现在用的连接。重连以后，旧连接可能过一会儿才断开 */
  private readonly sockets = new Map<string, LX.Socket>()
  /** 各连接上还没确认收到的换歌推送。重连以后，旧连接上的就不管了 */
  private readonly unconfirmedSongs = new WeakMap<LX.Socket, number>()
  private wss: LX.SocketServer | null = null

  registerSocketServer(wss: LX.SocketServer) {
    this.wss = wss
  }

  unregisterSocketServer() {
    this.wss = null
    for (const timer of this.releaseTimers.values()) clearTimeout(timer)
    this.releaseTimers.clear()
  }

  getRoomSnapshotByClientId(clientId: string): LX.Party.RoomSnapshot | null {
    const room = this.getRoomByClientId(clientId)
    return room ? this.createRoomSnapshot(room) : null
  }

  getRoomSummary(input: LX.Party.RoomResolveParams): LX.Party.RoomSummary | null {
    const room = this.getRoom(input)
    if (!room) return null
    return this.createRoomSummary(room)
  }

  createRoom(socket: LX.Socket, input: LX.Party.RoomCreateParams = {}): LX.Party.RoomSnapshot {
    // 参数全部检查完才退出原来的房间，出错时留在原处
    const roomCode = this.createUniqueRoomCode(parseText(input.roomCode))
    const password = parseText(input.password) || null
    const controlMode = parseControlMode(input.controlMode ?? 'host')
    const member = createMember(socket, parseName(input.displayName))
    const name = parseName(input.name) || getDefaultRoomName(member.displayName)
    this.leaveCurrentRoom(member.clientId)
    member.isHost = true
    const room: InternalRoom = {
      roomId: this.createUniqueRoomId(),
      roomCode,
      name,
      ownerClientId: member.clientId,
      password,
      members: new Map([[member.clientId, member]]),
      playback: createPlaybackState(),
      queueCursor: 0,
      settings: {
        controlMode,
        maxMembers: normalizeMaxMembers(input.maxMembers),
      },
      createdAt: member.joinedAt,
      updatedAt: member.joinedAt,
      revision: 0,
    }
    this.rooms.set(room.roomId, room)
    this.roomCodeMap.set(roomCode, room.roomId)
    this.memberRoomMap.set(member.clientId, room.roomId)
    return this.commit(room, 'room_created')
  }

  joinRoom(socket: LX.Socket, input: LX.Party.RoomJoinParams): LX.Party.RoomSnapshot {
    const { clientId, deviceName } = socket.keyInfo
    const room = this.getRoom(input)
    if (!room) throw new Error('room not found')
    if (room.password && room.password !== parseText(input.password)) throw new Error('invalid room password')
    const displayName = parseName(input.displayName)

    const member = room.members.get(clientId)
    if (member) {
      member.deviceName = deviceName
      member.displayName = displayName || member.displayName
      member.isOnline = true
      member.lastSeenAt = Date.now()
      member.isAway = false
      member.failedSongVersion = undefined
    } else {
      if (room.members.size >= room.settings.maxMembers && !this.releaseAbsentSeat(room)) throw new Error('room is full')
      this.leaveCurrentRoom(clientId)
      room.members.set(clientId, createMember(socket, displayName))
      this.memberRoomMap.set(clientId, room.roomId)
    }
    this.replaceAbsentOwner(room)
    this.clearReleaseTimer(room.roomId)
    return this.commit(room, 'room_joined')
  }

  leaveRoom(socket: LX.Socket): void {
    this.leaveCurrentRoom(socket.keyInfo.clientId)
  }

  dismissRoom(socket: LX.Socket): void {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertIsOwner(room, socket.keyInfo.clientId)
    const memberIds = Array.from(room.members.keys())
    this.destroyRoom(room, memberIds, 'room_dismissed')
  }

  getCurrentRoom(socket: LX.Socket): LX.Party.RoomSnapshot | null {
    return this.getRoomSnapshotByClientId(socket.keyInfo.clientId)
  }

  updateRoom(socket: LX.Socket, input: LX.Party.RoomUpdateParams): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertIsOwner(room, socket.keyInfo.clientId)
    const name = parseName(input.name) || room.name
    const password = input.password === undefined ? room.password : parseText(input.password) || null
    const controlMode = input.controlMode ? parseControlMode(input.controlMode) : room.settings.controlMode
    const maxMembers = input.maxMembers == null ? room.settings.maxMembers : normalizeMaxMembers(input.maxMembers)
    if (maxMembers < room.members.size) throw new Error('maxMembers can not be smaller than current member count')
    room.name = name
    room.password = password
    room.settings = { controlMode, maxMembers }
    return this.commit(room, 'room_updated')
  }

  transferOwner(socket: LX.Socket, targetClientId: string): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertIsOwner(room, socket.keyInfo.clientId)
    const targetMember = room.members.get(targetClientId)
    if (!targetMember) throw new Error('target member not found')
    if (!targetMember.isOnline) throw new Error('target member is offline')
    this.applyOwner(room, targetClientId)
    return this.commit(room, 'owner_transferred')
  }

  updateMember(socket: LX.Socket, input: LX.Party.MemberUpdateParams): LX.Party.RoomSnapshot {
    const { room, member } = this.requireMember(socket)
    this.applyMemberUpdate(member, socket, input)
    return this.commit(room, 'member_updated')
  }

  removeMember(socket: LX.Socket, targetClientId: string): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertIsOwner(room, socket.keyInfo.clientId)
    if (targetClientId === room.ownerClientId) throw new Error('host can not remove itself')
    if (!room.members.has(targetClientId)) throw new Error('target member not found')
    this.deleteMember(room, targetClientId)
    const snapshot = this.commit(room, 'member_removed')
    this.notifyClients([targetClientId], { reason: 'member_removed', room: null, roomId: room.roomId })
    return snapshot
  }

  updatePlayback(socket: LX.Socket, input: LX.Party.PlaybackUpdateParams): LX.Party.RoomSnapshot {
    const { room, member } = this.requireMember(socket)
    const { playback } = room
    if ((input.ifSongVersion != null && input.ifSongVersion !== playback.songVersion) ||
      (input.ifVersion != null && input.ifVersion !== playback.version)) return this.createRoomSnapshot(room)
    // 报告已经出声、告知下一首都不算操作房间，没有控制权的成员也可以
    if (input.started) return this.startClock(room, input)
    if (input.nextMusic !== undefined) return this.announceNext(room, member, input.nextMusic)
    this.assertCanControl(room, member.clientId)

    const queue = input.queue && this.createQueueItems(input.queue, member)
    let musicInfo = input.currentMusic && parseMusicInfo(input.currentMusic)
    let isNewSong = !!input.start || (!!musicInfo && !isSameMusic(musicInfo, playback.currentMusic))
    // 旧客户端每次都带上当前歌曲，新客户端只在换歌时带，并且一定有 start
    const isLegacy = musicInfo !== undefined && !input.start
    if (musicInfo === undefined && input.currentIndex != null) {
      const items = queue ?? playback.queue
      if (!(input.currentIndex >= -1 && input.currentIndex < items.length)) throw new Error('currentIndex out of range')
      musicInfo = items[input.currentIndex]?.musicInfo ?? null
      isNewSong ||= input.currentIndex !== playback.currentIndex
    }
    if (!musicInfo) isNewSong = false
    // 几个旧客户端会在一首歌放完时各自切到下一首。没看到别人刚换的歌就发来的，不能再把房间切走
    if (isLegacy && isNewSong && playback.operator?.clientId !== member.clientId && this.unconfirmedSongs.has(socket)) {
      return this.createRoomSnapshot(room)
    }

    if (queue) this.replaceQueue(room, queue)
    if (isNewSong) this.selectSong(room, member, musicInfo!, input.currentIndex)
    else if (musicInfo === null) {
      playback.currentMusic = null
      playback.currentIndex = -1
    }
    playback.duration = playback.currentMusic && (parseTime(input.duration) ?? playback.duration)
    const progress = isNewSong || !playback.currentMusic ? parseTime(input.progress) ?? 0 : parseTime(input.progress)
    const rate = parseRate(input.rate)
    if (musicInfo !== undefined || progress !== undefined || rate !== undefined || input.playing != null) {
      this.setClock(room, member, {
        progress,
        rate,
        playing: input.playing ?? playback.playing,
        waiting: isNewSong ? !!input.start : playback.waiting && !isLegacy,
      })
    }
    return this.commit(room, 'playback_updated', isNewSong)
  }

  setQueue(socket: LX.Socket, queue: LX.Party.QueueItemInput[]): LX.Party.RoomSnapshot {
    const { room, member } = this.requireController(socket)
    this.replaceQueue(room, this.createQueueItems(queue, member))
    return this.commit(room, 'queue_updated', this.playQueueIfIdle(room, member))
  }

  appendQueue(socket: LX.Socket, queue: LX.Party.QueueItemInput[]): LX.Party.RoomSnapshot {
    const { room, member } = this.requireController(socket)
    const { playback } = room
    const items = this.createQueueItems(queue, member, new Set(playback.queue.map(item => item.id)))
    if (!items.length) return this.createRoomSnapshot(room)
    this.trimPlayedItems(room, items.length)
    // 队列里没有等着放的歌时，把正在放的歌加进来就是从它开始排，不用再放一遍
    const { length } = playback.queue
    if (playback.currentIndex < 0 && room.queueCursor === length && isSameMusic(items[0].musicInfo, playback.currentMusic)) {
      playback.currentIndex = length
      room.queueCursor = length + 1
    }
    playback.queue.push(...items)
    return this.commit(room, 'queue_updated', this.playQueueIfIdle(room, member))
  }

  removeQueueItems(socket: LX.Socket, ids: string[]): LX.Party.RoomSnapshot {
    const { room } = this.requireController(socket)
    this.dropQueueItems(room, new Set(ids))
    return this.commit(room, 'queue_updated')
  }

  moveQueueItem(socket: LX.Socket, input: LX.Party.QueueMoveParams): LX.Party.RoomSnapshot {
    const { room } = this.requireController(socket)
    const { playback } = room
    const { queue } = playback
    const currentId = queue[playback.currentIndex]?.id
    const index = queue.findIndex(item => item.id === input.id)
    if (index < 0) throw new Error('queue item not found')
    const position = Math.max(0, Math.min(parseTime(input.position) ?? index, queue.length - 1))
    const [item] = queue.splice(index, 1)
    queue.splice(position, 0, item)
    if (index < room.queueCursor) room.queueCursor--
    if (currentId) {
      playback.currentIndex = queue.findIndex(item => item.id === currentId)
      room.queueCursor = playback.currentIndex + 1
    } else if (position < room.queueCursor) room.queueCursor++
    return this.commit(room, 'queue_updated')
  }

  ping(socket: LX.Socket, input?: LX.Party.MemberPresenceUpdate): LX.Party.RoomSnapshot | null {
    const room = this.getRoomByClientId(socket.keyInfo.clientId)
    const member = room?.members.get(socket.keyInfo.clientId)
    if (!room || !member) return null
    const isChanged = this.applyMemberUpdate(member, socket, input)
    if (this.replaceAbsentOwner(room)) return this.commit(room, 'owner_transferred')
    return isChanged ? this.commit(room, 'member_updated') : this.createRoomSnapshot(room)
  }

  syncSocket(socket: LX.Socket): LX.Party.RoomSnapshot | null {
    this.sockets.set(socket.keyInfo.clientId, socket)
    const room = this.getRoomByClientId(socket.keyInfo.clientId)
    if (!room) return null
    const member = room.members.get(socket.keyInfo.clientId)
    if (!member) return null
    this.clearReleaseTimer(room.roomId)
    return this.applyMemberUpdate(member, socket) ? this.commit(room, 'member_online') : this.createRoomSnapshot(room)
  }

  handleSocketClose(socket: LX.Socket) {
    const { clientId } = socket.keyInfo
    if (this.sockets.get(clientId) !== socket) return
    this.sockets.delete(clientId)
    const room = this.getRoomByClientId(clientId)
    const member = room?.members.get(clientId)
    if (!room || !member?.isOnline) return
    member.isOnline = false
    member.lastSeenAt = Date.now()
    this.commit(room, 'member_offline')
    this.scheduleReleaseIfNeeded(room)
  }

  private getRoom(input: LX.Party.RoomResolveParams): InternalRoom | null {
    if (input.roomId && this.rooms.has(input.roomId)) return this.rooms.get(input.roomId) ?? null
    if (input.roomCode) {
      const roomId = this.roomCodeMap.get(normalizeRoomCode(input.roomCode))
      if (roomId) return this.rooms.get(roomId) ?? null
    }
    return null
  }

  private getRoomByClientId(clientId: string): InternalRoom | null {
    const roomId = this.memberRoomMap.get(clientId)
    return roomId ? this.rooms.get(roomId) ?? null : null
  }

  private requireCurrentRoom(clientId: string) {
    const room = this.getRoomByClientId(clientId)
    if (!room) throw new Error('member is not in any room')
    return room
  }

  private requireMember(socket: LX.Socket) {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    const member = room.members.get(socket.keyInfo.clientId)
    if (!member) throw new Error('member not found')
    return { room, member }
  }

  private requireController(socket: LX.Socket) {
    const context = this.requireMember(socket)
    this.assertCanControl(context.room, context.member.clientId)
    return context
  }

  private assertIsOwner(room: InternalRoom, clientId: string) {
    if (room.ownerClientId !== clientId) throw new Error('only host can do this operation')
  }

  private assertCanControl(room: InternalRoom, clientId: string) {
    if (room.settings.controlMode === 'all') return
    this.assertIsOwner(room, clientId)
  }

  private applyOwner(room: InternalRoom, targetClientId: string) {
    room.ownerClientId = targetClientId
    for (const member of room.members.values()) member.isHost = member.clientId === targetClientId
  }

  /** 房主离开太久时，交给最早加入的在线成员，免得没人能接着放歌 */
  private replaceAbsentOwner(room: InternalRoom) {
    const owner = room.members.get(room.ownerClientId)
    if (owner && !isAbsent(owner)) return false
    const nextOwner = sortMembers(room.members.values()).find(member => member.isOnline)
    if (!nextOwner) return false
    this.applyOwner(room, nextOwner.clientId)
    return true
  }

  /** 让离线最久的成员让出位置 */
  private releaseAbsentSeat(room: InternalRoom) {
    const [member] = Array.from(room.members.values()).filter(isAbsent).sort((a, b) => a.lastSeenAt - b.lastSeenAt)
    if (!member) return false
    this.deleteMember(room, member.clientId)
    return true
  }

  private deleteMember(room: InternalRoom, clientId: string) {
    room.members.delete(clientId)
    this.memberRoomMap.delete(clientId)
    if (room.playback.leaderClientId === clientId) room.playback.leaderClientId = null
  }

  /** 返回其他成员看得到的内容是否有变化 */
  private applyMemberUpdate(member: LX.Party.Member, socket: LX.Socket, update?: LX.Party.MemberPresenceUpdate | null) {
    // 客户端没有给参数时，经过 JSON 传过来的是 null
    const input = update ?? {}
    const { displayName, deviceName, isOnline, isReady, isLoading, failedSongVersion, isAway } = member
    member.displayName = parseName(input.displayName) || displayName
    member.deviceName = socket.keyInfo.deviceName
    member.isOnline = true
    member.lastSeenAt = Date.now()
    if (input.isReady != null) member.isReady = !!input.isReady
    if (input.isLoading != null) member.isLoading = !!input.isLoading
    if (parseNumber(input.failedSongVersion) !== undefined) member.failedSongVersion = input.failedSongVersion
    if (input.isAway != null) member.isAway = !!input.isAway
    return !isOnline || member.displayName !== displayName || member.deviceName !== deviceName ||
      member.isReady !== isReady || member.isLoading !== isLoading || member.failedSongVersion !== failedSongVersion ||
      !!member.isAway !== !!isAway
  }

  private createQueueItems(queue: LX.Party.QueueItemInput[], member: LX.Party.Member, usedIds = new Set<string>()): LX.Party.QueueItem[] {
    if (queue.length > MAX_QUEUE_LENGTH) throw new Error('queue is full')
    const addedAt = Date.now()
    return queue.map(item => {
      let id = parseText(item.id)
      while (!id || usedIds.has(id)) id = randomString(QUEUE_ITEM_ID_LENGTH)
      usedIds.add(id)
      return {
        id,
        musicInfo: parseMusicInfo(item.musicInfo),
        addedAt,
        requestedBy: createOperator(member),
      }
    })
  }

  /** 换掉整个队列。正在放的歌照常放完，还在新队列里就从它往后放 */
  private replaceQueue(room: InternalRoom, queue: LX.Party.QueueItem[]) {
    const { playback } = room
    const currentId = playback.queue[playback.currentIndex]?.id
    playback.queue = queue
    playback.currentIndex = currentId ? queue.findIndex(item => item.id === currentId) : -1
    room.queueCursor = playback.currentIndex + 1
  }

  /** 移除正在放的歌也只是把它移出队列，接下来仍放它后面那首 */
  private dropQueueItems(room: InternalRoom, ids: Set<string>) {
    const { playback } = room
    const currentId = playback.queue[playback.currentIndex]?.id
    const isKept = (item: LX.Party.QueueItem) => !ids.has(item.id)
    room.queueCursor = playback.queue.slice(0, room.queueCursor).filter(isKept).length
    playback.queue = playback.queue.filter(isKept)
    playback.currentIndex = currentId ? playback.queue.findIndex(item => item.id === currentId) : -1
  }

  /** 放不下新加的歌时，从最早放过的开始腾位置 */
  private trimPlayedItems(room: InternalRoom, addedLength: number) {
    const { queue, currentIndex } = room.playback
    const excess = queue.length + addedLength - MAX_QUEUE_LENGTH
    if (excess <= 0) return
    const playedLength = currentIndex < 0 ? room.queueCursor : currentIndex
    if (excess > playedLength) throw new Error('queue is full')
    this.dropQueueItems(room, new Set(queue.slice(0, excess).map(item => item.id)))
  }

  /** 房间里还没有歌时，直接从队列开始放 */
  private playQueueIfIdle(room: InternalRoom, member: LX.Party.Member) {
    const { playback, queueCursor } = room
    const item = playback.queue[queueCursor]
    if (playback.currentMusic != null || !item) return false
    this.selectSong(room, member, item.musicInfo, queueCursor)
    this.setClock(room, member, { playing: true, progress: 0, waiting: true })
    return true
  }

  /** 换到另一首歌。index 是它在队列里的位置，不在队列里为 -1 */
  private selectSong(room: InternalRoom, member: LX.Party.Member, musicInfo: LX.Music.MusicInfo, index = -1) {
    const { playback } = room
    // 对方算出位置以后队列可能又变了，以歌曲为准
    if (index > -1 && !isSameMusic(playback.queue[index]?.musicInfo, musicInfo)) {
      index = playback.queue.findIndex(item => isSameMusic(item.musicInfo, musicInfo))
    }
    if (index > -1) room.queueCursor = index + 1
    // 队列里的歌只是插播，放完还是回到原来那个人的播放列表。替他换到他的下一首也一样
    if ((index < 0 && !isSameMusic(musicInfo, playback.nextMusic)) || !playback.leaderClientId) playback.leaderClientId = member.clientId
    playback.currentMusic = musicInfo
    playback.currentIndex = index
    playback.duration = null
    playback.nextMusic = null
    playback.songVersion++
  }

  /** 从现在起按新的状态计时。没给进度时停在房间此刻的位置 */
  private setClock(room: InternalRoom, member: LX.Party.Member, { playing, waiting, progress, rate }: {
    playing: boolean
    waiting: boolean
    progress?: number
    rate?: number
  }) {
    const { playback } = room
    const now = Date.now()
    playback.progress = progress ?? getProgress(playback, now)
    playback.progressAt = now
    playback.playing = playing && !!playback.currentMusic
    playback.waiting = waiting && playback.playing
    playback.rate = rate ?? playback.rate
    playback.version++
    playback.updatedAt = now
    playback.operator = createOperator(member)
  }

  /** 第一台设备出声时开始计时，晚一步的设备自己追上来 */
  private startClock(room: InternalRoom, input: LX.Party.PlaybackUpdateParams) {
    const { playback } = room
    if (!playback.waiting) return this.createRoomSnapshot(room)
    const progress = parseTime(input.progress) ?? playback.progress
    if (Math.abs(progress - playback.progress) < MAX_START_GAP) playback.progress = progress
    playback.progressAt = Date.now()
    playback.duration = parseTime(input.duration) ?? playback.duration
    playback.waiting = false
    playback.version++
    playback.updatedAt = playback.progressAt
    return this.commit(room, 'playback_updated')
  }

  /** 队列放完以后的下一首。从谁的播放列表放就由谁告知，中途改成仅房主可控也一样 */
  private announceNext(room: InternalRoom, member: LX.Party.Member, musicInfo: LX.Music.MusicInfo | null) {
    const { playback } = room
    if (playback.leaderClientId !== member.clientId) return this.createRoomSnapshot(room)
    playback.nextMusic = musicInfo && parseMusicInfo(musicInfo)
    return this.commit(room, 'playback_updated')
  }

  private createRoomSnapshot(room: InternalRoom): LX.Party.RoomSnapshot {
    const { playback, queueCursor } = room
    return {
      roomId: room.roomId,
      roomCode: room.roomCode,
      name: room.name,
      ownerClientId: room.ownerClientId,
      members: sortMembers(room.members.values()).map(member => ({ ...member })),
      settings: {
        ...room.settings,
        hasPassword: !!room.password,
      },
      playback: {
        ...playback,
        queue: [...playback.queue],
        nextIndex: queueCursor < playback.queue.length ? queueCursor : -1,
      },
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      revision: room.revision,
      serverTime: Date.now(),
    }
  }

  private createRoomSummary(room: InternalRoom): LX.Party.RoomSummary {
    const owner = room.members.get(room.ownerClientId)
    return {
      roomId: room.roomId,
      roomCode: room.roomCode,
      name: room.name,
      ownerClientId: room.ownerClientId,
      ownerName: owner?.displayName ?? '',
      memberCount: room.members.size,
      onlineCount: Array.from(room.members.values()).filter(member => member.isOnline).length,
      maxMembers: room.settings.maxMembers,
      hasPassword: !!room.password,
      controlMode: room.settings.controlMode,
      currentMusic: room.playback.currentMusic,
      playing: room.playback.playing,
    }
  }

  private leaveCurrentRoom(clientId: string) {
    const room = this.getRoomByClientId(clientId)
    if (!room) return
    this.deleteMember(room, clientId)
    if (!room.members.size) {
      this.destroyRoom(room, [clientId], 'room_left')
      return
    }
    const isOwner = room.ownerClientId === clientId
    if (isOwner) {
      const members = sortMembers(room.members.values())
      this.applyOwner(room, (members.find(member => member.isOnline) ?? members[0]).clientId)
    }
    this.commit(room, isOwner ? 'owner_transferred' : 'room_left')
    this.notifyClients([clientId], { reason: 'room_left', room: null, roomId: room.roomId })
    this.scheduleReleaseIfNeeded(room)
  }

  /** 房间有变化：通知所有成员，并返回同一份快照 */
  private commit(room: InternalRoom, reason: LX.Sync.Party.SyncReason, isNewSong = false) {
    room.updatedAt = Date.now()
    room.revision++
    const snapshot = this.createRoomSnapshot(room)
    this.notifyClients(Array.from(room.members.keys()), { reason, room: snapshot }, isNewSong)
    return snapshot
  }

  private notifyClients(clientIds: string[], data: LX.Sync.Party.NotifyAction['data'], isNewSong = false) {
    if (!this.wss || !clientIds.length) return
    const targetIds = new Set(clientIds)
    const action: LX.Sync.Party.NotifyAction = { action: 'party_room_state', data }
    for (const client of this.wss.clients) {
      if (!client.moduleReadys?.party || !targetIds.has(client.keyInfo.clientId)) continue
      if (isNewSong) this.unconfirmedSongs.set(client, (this.unconfirmedSongs.get(client) ?? 0) + 1)
      void client.remoteQueueParty.onPartySyncAction(action).catch(() => {
        client.close(SYNC_CLOSE_CODE.failed)
      }).finally(() => {
        if (!isNewSong) return
        const count = (this.unconfirmedSongs.get(client) ?? 0) - 1
        if (count > 0) this.unconfirmedSongs.set(client, count)
        else this.unconfirmedSongs.delete(client)
      })
    }
  }

  private destroyRoom(room: InternalRoom, notifyClientIds: string[], reason: LX.Sync.Party.SyncReason) {
    this.rooms.delete(room.roomId)
    this.roomCodeMap.delete(room.roomCode)
    this.clearReleaseTimer(room.roomId)
    for (const memberId of room.members.keys()) this.memberRoomMap.delete(memberId)
    for (const memberId of notifyClientIds) this.memberRoomMap.delete(memberId)
    this.notifyClients(notifyClientIds, { reason, room: null, roomId: room.roomId })
  }

  private scheduleReleaseIfNeeded(room: InternalRoom) {
    const hasOnlineMember = Array.from(room.members.values()).some(member => member.isOnline)
    if (hasOnlineMember) {
      this.clearReleaseTimer(room.roomId)
      return
    }
    if (this.releaseTimers.has(room.roomId)) return
    this.releaseTimers.set(room.roomId, setTimeout(() => {
      this.releaseTimers.delete(room.roomId)
      const currentRoom = this.rooms.get(room.roomId)
      if (!currentRoom) return
      const stillOffline = Array.from(currentRoom.members.values()).every(member => !member.isOnline)
      if (!stillOffline) return
      this.destroyRoom(currentRoom, Array.from(currentRoom.members.keys()), 'room_dismissed')
    }, ROOM_RELEASE_DELAY))
  }

  private clearReleaseTimer(roomId: string) {
    const timer = this.releaseTimers.get(roomId)
    if (!timer) return
    clearTimeout(timer)
    this.releaseTimers.delete(roomId)
  }

  private createUniqueRoomCode(roomCode?: string) {
    if (roomCode) {
      const normalizedCode = normalizeRoomCode(roomCode)
      if (!ROOM_CODE_REGEX.test(normalizedCode)) throw new Error('roomCode must be 4-12 chars of A-Z or 0-9')
      if (this.roomCodeMap.has(normalizedCode)) throw new Error('roomCode already exists')
      return normalizedCode
    }
    while (true) {
      const code = randomString(ROOM_CODE_LENGTH)
      if (!this.roomCodeMap.has(code)) return code
    }
  }

  private createUniqueRoomId() {
    while (true) {
      const roomId = randomString(ROOM_ID_LENGTH)
      if (!this.rooms.has(roomId)) return roomId
    }
  }
}

export const partyManage = new PartyManage()
