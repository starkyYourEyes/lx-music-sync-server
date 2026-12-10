const handler: LX.Sync.ServerSyncHandlerPartyActions<LX.Socket> = {
  async party_room_resolve(_socket, input) {
    return global.event_party.party_room_resolve(input)
  },
  async party_room_create(socket, input) {
    return global.event_party.party_room_create(socket, input)
  },
  async party_room_join(socket, input) {
    return global.event_party.party_room_join(socket, input)
  },
  async party_room_leave(socket) {
    return global.event_party.party_room_leave(socket)
  },
  async party_room_dismiss(socket) {
    return global.event_party.party_room_dismiss(socket)
  },
  async party_room_get_current(socket) {
    return global.event_party.party_room_get_current(socket)
  },
  async party_room_update(socket, input) {
    return global.event_party.party_room_update(socket, input)
  },
  async party_room_transfer_owner(socket, targetClientId) {
    return global.event_party.party_room_transfer_owner(socket, targetClientId)
  },
  async party_member_update(socket, input) {
    return global.event_party.party_member_update(socket, input)
  },
  async party_member_remove(socket, targetClientId) {
    return global.event_party.party_member_remove(socket, targetClientId)
  },
  async party_playback_update(socket, input) {
    return global.event_party.party_playback_update(socket, input)
  },
  async party_queue_set(socket, queue) {
    return global.event_party.party_queue_set(socket, queue)
  },
  async party_queue_append(socket, queue) {
    return global.event_party.party_queue_append(socket, queue)
  },
  async party_queue_remove(socket, ids) {
    return global.event_party.party_queue_remove(socket, ids)
  },
  async party_queue_move(socket, input) {
    return global.event_party.party_queue_move(socket, input)
  },
  async party_ping(socket, input) {
    return global.event_party.party_ping(socket, input)
  },
}

export default handler
