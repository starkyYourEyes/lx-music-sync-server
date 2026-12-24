import { getUserSpace } from '@/user'
import { notifyListChanged } from '../../listProfile'
import { createRelay } from '../../relay'
import { sendPeerAction } from './peerLists'

/** 会增减歌单的操作，之后还要同步歌单的资料 */
export const isMembershipChange = ({ action }: LX.Sync.List.ActionList) => {
  return action == 'list_create' || action == 'list_remove' || action == 'list_data_overwrite'
}

export default createRelay<LX.Sync.List.ActionList>('list', async(client, action) => {
  await sendPeerAction(client, action)
  if (isMembershipChange(action)) notifyListChanged(client)
}, async(client, key) => {
  await getUserSpace(client.userInfo.name).listManage.updateDeviceSnapshotKey(client.keyInfo.clientId, key)
})
