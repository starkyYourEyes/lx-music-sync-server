import { File } from '@/constants'
import { type UserDataManage } from '@/user/data'
import { SnapshotDataManage as BaseSnapshotDataManage } from '../snapshotDataManage'
import { syncListData } from './listSyncScope'
import { completeLists, dropEmptySongs } from './utils'

export class SnapshotDataManage extends BaseSnapshotDataManage<LX.Sync.List.ListData> {
  constructor(userDataManage: UserDataManage) {
    super(userDataManage, File.listDir, File.listSnapshotDir, File.listSnapshotInfoJSON)
  }

  protected decode(_name: string, content: string) {
    const listData = JSON.parse(content) as LX.Sync.List.ListData | null
    if (![listData?.defaultList, listData?.loveList, listData?.userList].every(Array.isArray)) throw new Error('lists missing')
    // Old client baselines remain readable without merging their account caches.
    return completeLists(dropEmptySongs(syncListData(listData!)))
  }
}
