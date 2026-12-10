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
}
