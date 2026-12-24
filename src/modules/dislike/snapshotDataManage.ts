import { File } from '@/constants'
import { type UserDataManage } from '@/user/data'
import { toMD5 } from '@/utils'
import { SnapshotDataManage as BaseSnapshotDataManage } from '../snapshotDataManage'

export class SnapshotDataManage extends BaseSnapshotDataManage<LX.Dislike.DislikeRules> {
  constructor(userDataManage: UserDataManage) {
    super(userDataManage, File.dislikeDir, File.dislikeSnapshotDir, File.dislikeSnapshotInfoJSON)
  }

  protected decode(name: string, content: string) {
    // 只是一段文字，写了一半也看不出来，要和文件名里的 MD5 比较。没有规则时文件本来就是空的
    if (toMD5(content.trim()) != name) throw new Error('content does not match its name')
    return content
  }
}
