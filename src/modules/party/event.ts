import { EventEmitter } from 'events'
import { partyManage } from './manage'

export class PartyEvent extends EventEmitter {
  async party_room_resolve(input: LX.Party.RoomResolveParams) {
    return partyManage.getRoomSummary(input)
  }

  async party_room_create(socket: LX.Socket, input: LX.Party.RoomCreateParams) {
    const room = partyManage.createRoom(socket, input)
    this.emit('party_room_create', socket.userInfo.name, room)
    return room
  }

  async party_room_join(socket: LX.Socket, input: LX.Party.RoomJoinParams) {
    const room = partyManage.joinRoom(socket, input)
    this.emit('party_room_join', socket.userInfo.name, room)
    return room
  }

  async party_room_leave(socket: LX.Socket) {
    partyManage.leaveRoom(socket)
    this.emit('party_room_leave', socket.userInfo.name, socket.keyInfo.clientId)
  }

  async party_room_dismiss(socket: LX.Socket) {
    partyManage.dismissRoom(socket)
    this.emit('party_room_dismiss', socket.userInfo.name, socket.keyInfo.clientId)
  }

  async party_room_get_current(socket: LX.Socket) {
    return partyManage.getCurrentRoom(socket)
  }

  async party_room_update(socket: LX.Socket, input: LX.Party.RoomUpdateParams) {
    const room = partyManage.updateRoom(socket, input)
    this.emit('party_room_update', socket.userInfo.name, room)
    return room
  }

  async party_room_transfer_owner(socket: LX.Socket, targetClientId: string) {
    const room = partyManage.transferOwner(socket, targetClientId)
    this.emit('party_room_transfer_owner', socket.userInfo.name, room)
    return room
  }

  async party_member_update(socket: LX.Socket, input: LX.Party.MemberUpdateParams) {
    const room = partyManage.updateMember(socket, input)
    this.emit('party_member_update', socket.userInfo.name, room)
    return room
  }

  async party_member_remove(socket: LX.Socket, targetClientId: string) {
    const room = partyManage.removeMember(socket, targetClientId)
    this.emit('party_member_remove', socket.userInfo.name, room)
    return room
  }

  async party_playback_update(socket: LX.Socket, input: LX.Party.PlaybackUpdateParams) {
    const room = partyManage.updatePlayback(socket, input)
    this.emit('party_playback_update', socket.userInfo.name, room)
    return room
  }

  async party_queue_set(socket: LX.Socket, queue: LX.Party.QueueItemInput[]) {
    const room = partyManage.setQueue(socket, queue)
    this.emit('party_queue_set', socket.userInfo.name, room)
    return room
  }

  async party_queue_append(socket: LX.Socket, queue: LX.Party.QueueItemInput[]) {
    const room = partyManage.appendQueue(socket, queue)
    this.emit('party_queue_append', socket.userInfo.name, room)
    return room
  }

  async party_queue_remove(socket: LX.Socket, ids: string[]) {
    const room = partyManage.removeQueueItems(socket, ids)
    this.emit('party_queue_remove', socket.userInfo.name, room)
    return room
  }

  async party_queue_move(socket: LX.Socket, input: LX.Party.QueueMoveParams) {
    const room = partyManage.moveQueueItem(socket, input)
    this.emit('party_queue_move', socket.userInfo.name, room)
    return room
  }

  async party_ping(socket: LX.Socket, input?: LX.Party.MemberPresenceUpdate) {
    return partyManage.ping(socket, input)
  }
}

type EventMethods = Omit<EventType, keyof EventEmitter>
declare class EventType extends PartyEvent {
  on<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
  once<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
  off<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
}
export type PartyEventType = Omit<EventType, keyof Omit<EventEmitter, 'on' | 'off' | 'once'>>
