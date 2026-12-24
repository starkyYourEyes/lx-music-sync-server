import { partyManage } from '../manage'

export const sync = async(socket: LX.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
    partyManage.handleSocketClose(socket)
  })

  const room = partyManage.syncSocket(socket)
  await socket.remoteQueueParty.party_sync_set_room_state(room)
  if (disconnected) throw new Error('disconnected')
  await socket.remoteQueueParty.party_sync_finished()
  socket.moduleReadys.party = true
  // 上面这两步期间收不到推送，房间有变化就补发一次
  const latestRoom = partyManage.getCurrentRoom(socket)
  if (latestRoom?.revision === room?.revision) return
  await socket.remoteQueueParty.onPartySyncAction({ action: 'party_room_state', data: { reason: 'initial_sync', room: latestRoom } })
}
