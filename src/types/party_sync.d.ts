declare namespace LX {
  namespace Sync {
    namespace Party {
      interface SyncActionBase<A> {
        action: A
      }

      interface SyncActionData<A, D> extends SyncActionBase<A> {
        data: D
      }

      type SyncAction<A, D = undefined> = D extends undefined ? SyncActionBase<A> : SyncActionData<A, D>

      type SyncReason = 'initial_sync'
      | 'room_created'
      | 'room_joined'
      | 'room_left'
      | 'room_dismissed'
      | 'room_updated'
      | 'owner_transferred'
      | 'member_updated'
      | 'member_removed'
      | 'member_online'
      | 'member_offline'
      | 'playback_updated'
      | 'queue_updated'
      | 'heartbeat'

      type NotifyAction = SyncAction<'party_room_state', {
        reason: SyncReason
        room: LX.Party.RoomSnapshot | null
        /** room 为 null 时，离开的是哪个房间 */
        roomId?: string
      }>
    }
  }
}
