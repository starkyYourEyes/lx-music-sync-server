import { randomBytes } from 'node:crypto'
import { SYNC_CLOSE_CODE } from '@/constants'

interface InternalRoom {
  roomId: string
  roomCode: string
  name: string
  ownerClientId: string
  password: string | null
  members: Map<string, LX.Party.Member>
  playback: LX.Party.PlaybackState
  settings: Omit<LX.Party.RoomSettings, 'hasPassword'>
  createdAt: number
  updatedAt: number
}

const ROOM_NAME_SUFFIX = "'s party room"
const ROOM_CODE_LENGTH = 6
const ROOM_ID_LENGTH = 16
const ROOM_CODE_REGEX = /^[A-Z0-9]{4,12}$/
const MAX_MEMBERS_LIMIT = 32
const MIN_MEMBERS_LIMIT = 2
const ROOM_RELEASE_DELAY = 5 * 60 * 1000

const cloneMusicInfo = (musicInfo: LX.Music.MusicInfo | null): LX.Music.MusicInfo | null => {
  return musicInfo == null ? null : JSON.parse(JSON.stringify(musicInfo)) as LX.Music.MusicInfo
}

const cloneOperator = (operator: LX.Party.OperatorInfo | null): LX.Party.OperatorInfo | null => {
  return operator == null ? null : { ...operator }
}

const randomString = (length: number) => randomBytes(length * 2)
  .toString('base64')
  .replace(/[+/=]/g, '')
  .toUpperCase()
  .slice(0, length)

const normalizeRoomCode = (roomCode: string) => roomCode.trim().toUpperCase()

const createOperator = (socket: LX.Socket): LX.Party.OperatorInfo => ({
  clientId: socket.keyInfo.clientId,
  userName: socket.userInfo.name,
  deviceName: socket.keyInfo.deviceName,
  displayName: socket.userInfo.name,
})

const createMember = (socket: LX.Socket, displayName?: string): LX.Party.Member => {
  const now = Date.now()
  return {
    clientId: socket.keyInfo.clientId,
    userName: socket.userInfo.name,
    deviceName: socket.keyInfo.deviceName,
    displayName: displayName?.trim() || socket.userInfo.name,
    isHost: false,
    isOnline: true,
    isReady: false,
    isLoading: false,
    joinedAt: now,
    lastSeenAt: now,
  }
}

const createPlaybackState = (): LX.Party.PlaybackState => {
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
  }
}

const normalizeMaxMembers = (maxMembers?: number) => {
  const value = Math.trunc(maxMembers ?? 8)
  if (Number.isNaN(value)) return 8
  return Math.max(MIN_MEMBERS_LIMIT, Math.min(MAX_MEMBERS_LIMIT, value))
}

const sortMembers = (members: Iterable<LX.Party.Member>) => {
  return Array.from(members).sort((a, b) => a.joinedAt - b.joinedAt || a.clientId.localeCompare(b.clientId))
}

export class PartyManage {
  private readonly rooms = new Map<string, InternalRoom>()
  private readonly roomCodeMap = new Map<string, string>()
  private readonly memberRoomMap = new Map<string, string>()
  private readonly releaseTimers = new Map<string, NodeJS.Timeout>()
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
    this.leaveCurrentRoom(socket.keyInfo.clientId)
    const now = Date.now()
    const roomId = this.createUniqueRoomId()
    const roomCode = this.createUniqueRoomCode(input.roomCode)
    const member = createMember(socket, input.displayName)
    member.isHost = true
    const room: InternalRoom = {
      roomId,
      roomCode,
      name: input.name?.trim() || `${socket.userInfo.name}${ROOM_NAME_SUFFIX}`,
      ownerClientId: member.clientId,
      password: input.password?.trim() || null,
      members: new Map([[member.clientId, member]]),
      playback: createPlaybackState(),
      settings: {
        controlMode: input.controlMode ?? 'host',
        maxMembers: normalizeMaxMembers(input.maxMembers),
      },
      createdAt: now,
      updatedAt: now,
    }
    this.rooms.set(roomId, room)
    this.roomCodeMap.set(roomCode, roomId)
    this.memberRoomMap.set(member.clientId, roomId)
    this.clearReleaseTimer(room.roomId)
    this.broadcastRoomState(room, 'room_created')
    return this.createRoomSnapshot(room)
  }

  joinRoom(socket: LX.Socket, input: LX.Party.RoomJoinParams): LX.Party.RoomSnapshot {
    const room = this.getRoom(input)
    if (!room) throw new Error('room not found')
    if (room.password && room.password !== (input.password?.trim() || '')) throw new Error('invalid room password')

    const currentRoom = this.getRoomByClientId(socket.keyInfo.clientId)
    if (currentRoom && currentRoom.roomId !== room.roomId) this.leaveCurrentRoom(socket.keyInfo.clientId)

    let member = room.members.get(socket.keyInfo.clientId)
    if (!member) {
      if (room.members.size >= room.settings.maxMembers) throw new Error('room is full')
      member = createMember(socket, input.displayName)
      room.members.set(member.clientId, member)
    } else {
      member.deviceName = socket.keyInfo.deviceName
      member.displayName = input.displayName?.trim() || member.displayName || socket.userInfo.name
      member.isOnline = true
      member.lastSeenAt = Date.now()
    }
    room.updatedAt = Date.now()
    this.memberRoomMap.set(member.clientId, room.roomId)
    this.clearReleaseTimer(room.roomId)
    this.broadcastRoomState(room, 'room_joined')
    return this.createRoomSnapshot(room)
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
    if (input.name != null) room.name = input.name.trim() || room.name
    if (input.password !== undefined) room.password = input.password?.trim() || null
    if (input.controlMode) room.settings.controlMode = input.controlMode
    if (input.maxMembers != null) {
      const maxMembers = normalizeMaxMembers(input.maxMembers)
      if (maxMembers < room.members.size) throw new Error('maxMembers can not be smaller than current member count')
      room.settings.maxMembers = maxMembers
    }
    room.updatedAt = Date.now()
    this.broadcastRoomState(room, 'room_updated')
    return this.createRoomSnapshot(room)
  }

  transferOwner(socket: LX.Socket, targetClientId: string): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertIsOwner(room, socket.keyInfo.clientId)
    const targetMember = room.members.get(targetClientId)
    if (!targetMember) throw new Error('target member not found')
    this.applyOwner(room, targetClientId)
    room.updatedAt = Date.now()
    this.broadcastRoomState(room, 'owner_transferred')
    return this.createRoomSnapshot(room)
  }

  updateMember(socket: LX.Socket, input: LX.Party.MemberUpdateParams): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    const member = room.members.get(socket.keyInfo.clientId)
    if (!member) throw new Error('member not found')
    this.applyMemberUpdate(member, socket, input)
    room.updatedAt = Date.now()
    this.broadcastRoomState(room, 'member_updated')
    return this.createRoomSnapshot(room)
  }

  removeMember(socket: LX.Socket, targetClientId: string): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertIsOwner(room, socket.keyInfo.clientId)
    if (targetClientId === room.ownerClientId) throw new Error('host can not remove itself')
    if (!room.members.has(targetClientId)) throw new Error('target member not found')
    room.members.delete(targetClientId)
    this.memberRoomMap.delete(targetClientId)
    room.updatedAt = Date.now()
    this.broadcastRoomState(room, 'member_removed')
    this.notifyClients([targetClientId], 'member_removed', null)
    return this.createRoomSnapshot(room)
  }

  updatePlayback(socket: LX.Socket, input: LX.Party.PlaybackUpdateParams): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertCanControl(room, socket.keyInfo.clientId)
    const now = Date.now()
    if (input.queue) room.playback.queue = this.createQueueItems(input.queue, socket)
    if (input.currentIndex !== undefined) {
      if (input.currentIndex < -1 || input.currentIndex >= room.playback.queue.length) throw new Error('currentIndex out of range')
      room.playback.currentIndex = input.currentIndex
      if (input.currentMusic === undefined) {
        room.playback.currentMusic = input.currentIndex > -1
          ? cloneMusicInfo(room.playback.queue[input.currentIndex]?.musicInfo ?? null)
          : null
      }
    }
    if (input.currentMusic !== undefined) room.playback.currentMusic = cloneMusicInfo(input.currentMusic)
    if (input.playing !== undefined) room.playback.playing = input.playing
    if (input.progress !== undefined) room.playback.progress = Math.max(0, Math.trunc(input.progress))
    if (input.progressAt !== undefined) room.playback.progressAt = Math.max(0, Math.trunc(input.progressAt))
    else if (this.hasPlaybackAnchorUpdate(input)) room.playback.progressAt = now
    if (input.duration !== undefined) room.playback.duration = input.duration == null ? null : Math.max(0, Math.trunc(input.duration))
    if (input.rate !== undefined) room.playback.rate = input.rate > 0 ? input.rate : room.playback.rate
    if (!room.playback.queue.length && room.playback.currentIndex !== -1) room.playback.currentIndex = -1
    room.playback.updatedAt = now
    room.playback.version += 1
    room.playback.operator = createOperator(socket)
    room.updatedAt = now
    this.broadcastRoomState(room, 'playback_updated')
    return this.createRoomSnapshot(room)
  }

  setQueue(socket: LX.Socket, queue: LX.Party.QueueItemInput[]): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertCanControl(room, socket.keyInfo.clientId)
    room.playback.queue = this.createQueueItems(queue, socket)
    this.repairPlaybackAfterQueueChange(room, socket)
    this.broadcastRoomState(room, 'queue_updated')
    return this.createRoomSnapshot(room)
  }

  appendQueue(socket: LX.Socket, queue: LX.Party.QueueItemInput[]): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertCanControl(room, socket.keyInfo.clientId)
    room.playback.queue.push(...this.createQueueItems(queue, socket))
    this.repairPlaybackAfterQueueChange(room, socket, false)
    this.broadcastRoomState(room, 'queue_updated')
    return this.createRoomSnapshot(room)
  }

  removeQueueItems(socket: LX.Socket, ids: string[]): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertCanControl(room, socket.keyInfo.clientId)
    if (!ids.length) return this.createRoomSnapshot(room)
    const currentId = room.playback.queue[room.playback.currentIndex]?.id
    room.playback.queue = room.playback.queue.filter(item => !ids.includes(item.id))
    const nextIndex = currentId ? room.playback.queue.findIndex(item => item.id === currentId) : -1
    room.playback.currentIndex = nextIndex
    room.playback.currentMusic = nextIndex > -1 ? cloneMusicInfo(room.playback.queue[nextIndex].musicInfo) : null
    this.touchPlayback(room, socket)
    this.broadcastRoomState(room, 'queue_updated')
    return this.createRoomSnapshot(room)
  }

  moveQueueItem(socket: LX.Socket, input: LX.Party.QueueMoveParams): LX.Party.RoomSnapshot {
    const room = this.requireCurrentRoom(socket.keyInfo.clientId)
    this.assertCanControl(room, socket.keyInfo.clientId)
    const currentId = room.playback.queue[room.playback.currentIndex]?.id ?? null
    const index = room.playback.queue.findIndex(item => item.id === input.id)
    if (index < 0) throw new Error('queue item not found')
    const [item] = room.playback.queue.splice(index, 1)
    const position = Math.max(0, Math.min(input.position, room.playback.queue.length))
    room.playback.queue.splice(position, 0, item)
    room.playback.currentIndex = currentId ? room.playback.queue.findIndex(queueItem => queueItem.id === currentId) : -1
    this.touchPlayback(room, socket)
    this.broadcastRoomState(room, 'queue_updated')
    return this.createRoomSnapshot(room)
  }

  ping(socket: LX.Socket, input?: LX.Party.MemberPresenceUpdate): LX.Party.RoomSnapshot | null {
    const room = this.getRoomByClientId(socket.keyInfo.clientId)
    if (!room) return null
    const member = room.members.get(socket.keyInfo.clientId)
    if (!member) return null
    this.applyMemberUpdate(member, socket, input)
    room.updatedAt = Date.now()
    this.broadcastRoomState(room, input ? 'member_updated' : 'heartbeat')
    return this.createRoomSnapshot(room)
  }

  syncSocket(socket: LX.Socket): LX.Party.RoomSnapshot | null {
    const room = this.getRoomByClientId(socket.keyInfo.clientId)
    if (!room) return null
    const member = room.members.get(socket.keyInfo.clientId)
    if (!member) return null
    const wasOffline = !member.isOnline
    member.deviceName = socket.keyInfo.deviceName
    member.isOnline = true
    member.lastSeenAt = Date.now()
    room.updatedAt = Date.now()
    this.clearReleaseTimer(room.roomId)
    if (wasOffline) this.broadcastRoomState(room, 'member_online')
    return this.createRoomSnapshot(room)
  }

  handleSocketClose(socket: LX.Socket) {
    const room = this.getRoomByClientId(socket.keyInfo.clientId)
    if (!room) return
    const member = room.members.get(socket.keyInfo.clientId)
    if (!member || !member.isOnline) return
    member.isOnline = false
    member.lastSeenAt = Date.now()
    room.updatedAt = Date.now()
    this.broadcastRoomState(room, 'member_offline')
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

  private applyMemberUpdate(member: LX.Party.Member, socket: LX.Socket, input?: LX.Party.MemberPresenceUpdate) {
    member.deviceName = socket.keyInfo.deviceName
    member.isOnline = true
    member.lastSeenAt = Date.now()
    if (!input) return
    if (input.displayName != null) member.displayName = input.displayName.trim() || member.displayName
    if (input.isReady != null) member.isReady = input.isReady
    if (input.isLoading != null) member.isLoading = input.isLoading
  }

  private createQueueItems(queue: LX.Party.QueueItemInput[], socket: LX.Socket): LX.Party.QueueItem[] {
    const operator = createOperator(socket)
    const now = Date.now()
    return queue.map((item, index) => ({
      id: item.id?.trim() || `${randomString(10)}${index}`,
      musicInfo: cloneMusicInfo(item.musicInfo) as LX.Music.MusicInfo,
      addedAt: now,
      requestedBy: { ...operator },
    }))
  }

  private hasPlaybackAnchorUpdate(input: LX.Party.PlaybackUpdateParams) {
    return input.currentMusic !== undefined
      || input.currentIndex !== undefined
      || input.playing !== undefined
      || input.progress !== undefined
      || input.queue !== undefined
  }

  private touchPlayback(room: InternalRoom, socket: LX.Socket) {
    const now = Date.now()
    room.playback.updatedAt = now
    room.playback.progressAt = now
    room.playback.version += 1
    room.playback.operator = createOperator(socket)
    room.updatedAt = now
  }

  private repairPlaybackAfterQueueChange(room: InternalRoom, socket: LX.Socket, resetWhenEmpty = true) {
    if (!room.playback.queue.length) {
      if (resetWhenEmpty) {
        room.playback.currentIndex = -1
        room.playback.currentMusic = null
      }
    } else if (room.playback.currentIndex < 0 || room.playback.currentIndex >= room.playback.queue.length) {
      room.playback.currentIndex = 0
      room.playback.currentMusic = cloneMusicInfo(room.playback.queue[0].musicInfo)
    }
    this.touchPlayback(room, socket)
  }

  private createRoomSnapshot(room: InternalRoom): LX.Party.RoomSnapshot {
    return {
      roomId: room.roomId,
      roomCode: room.roomCode,
      name: room.name,
      ownerClientId: room.ownerClientId,
      members: sortMembers(room.members.values()).map(member => ({ ...member })),
      settings: {
        controlMode: room.settings.controlMode,
        maxMembers: room.settings.maxMembers,
        hasPassword: !!room.password,
      },
      playback: {
        currentMusic: cloneMusicInfo(room.playback.currentMusic),
        currentIndex: room.playback.currentIndex,
        queue: room.playback.queue.map(item => ({
          ...item,
          requestedBy: { ...item.requestedBy },
          musicInfo: cloneMusicInfo(item.musicInfo) as LX.Music.MusicInfo,
        })),
        playing: room.playback.playing,
        progress: room.playback.progress,
        progressAt: room.playback.progressAt,
        duration: room.playback.duration,
        rate: room.playback.rate,
        version: room.playback.version,
        updatedAt: room.playback.updatedAt,
        operator: cloneOperator(room.playback.operator),
      },
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
    }
  }

  private createRoomSummary(room: InternalRoom): LX.Party.RoomSummary {
    const owner = room.members.get(room.ownerClientId)
    return {
      roomId: room.roomId,
      roomCode: room.roomCode,
      name: room.name,
      ownerClientId: room.ownerClientId,
      ownerName: owner?.displayName || owner?.userName || '',
      memberCount: room.members.size,
      onlineCount: Array.from(room.members.values()).filter(member => member.isOnline).length,
      maxMembers: room.settings.maxMembers,
      hasPassword: !!room.password,
      controlMode: room.settings.controlMode,
      currentMusic: cloneMusicInfo(room.playback.currentMusic),
      playing: room.playback.playing,
    }
  }

  private leaveCurrentRoom(clientId: string) {
    const room = this.getRoomByClientId(clientId)
    if (!room) return
    const leavingOwner = room.ownerClientId === clientId
    room.members.delete(clientId)
    this.memberRoomMap.delete(clientId)
    room.updatedAt = Date.now()
    if (!room.members.size) {
      this.destroyRoom(room, [clientId], 'room_left')
      return
    }
    if (leavingOwner) {
      const nextOwner = sortMembers(room.members.values())[0]
      if (nextOwner) this.applyOwner(room, nextOwner.clientId)
    }
    const reason: LX.Sync.Party.SyncReason = leavingOwner ? 'owner_transferred' : 'room_left'
    this.broadcastRoomState(room, reason)
    this.notifyClients([clientId], 'room_left', null)
  }

  private broadcastRoomState(room: InternalRoom, reason: LX.Sync.Party.SyncReason) {
    this.notifyClients(Array.from(room.members.keys()), reason, this.createRoomSnapshot(room))
  }

  private notifyClients(clientIds: string[], reason: LX.Sync.Party.SyncReason, room: LX.Party.RoomSnapshot | null) {
    if (!this.wss || !clientIds.length) return
    const targetIds = new Set(clientIds)
    const action: LX.Sync.Party.NotifyAction = {
      action: 'party_room_state',
      data: {
        reason,
        room,
      },
    }
    for (const client of this.wss.clients) {
      if (!client.moduleReadys?.party || !targetIds.has(client.keyInfo.clientId)) continue
      void client.remoteQueueParty.onPartySyncAction(action).catch(() => {
        client.close(SYNC_CLOSE_CODE.failed)
      })
    }
  }

  private destroyRoom(room: InternalRoom, notifyClientIds: string[], reason: LX.Sync.Party.SyncReason) {
    this.rooms.delete(room.roomId)
    this.roomCodeMap.delete(room.roomCode)
    this.clearReleaseTimer(room.roomId)
    for (const memberId of room.members.keys()) this.memberRoomMap.delete(memberId)
    for (const memberId of notifyClientIds) this.memberRoomMap.delete(memberId)
    this.notifyClients(notifyClientIds, reason, null)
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
