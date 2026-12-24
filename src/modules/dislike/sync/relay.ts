import { getUserSpace } from '@/user'
import { createRelay } from '../../relay'

export default createRelay<LX.Sync.Dislike.ActionList>('dislike', async(client, action) => {
  await client.remoteQueueDislike.onDislikeSyncAction(action)
}, async(client, key) => {
  await getUserSpace(client.userInfo.name).dislikeManage.updateDeviceSnapshotKey(client.keyInfo.clientId, key)
})
