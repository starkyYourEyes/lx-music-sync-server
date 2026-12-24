import { SPLIT_CHAR } from '@/constants'
import { syncLog } from '@/utils/log4js'
import { type SnapshotDataManage } from './snapshotDataManage'
import { filterRules } from './utils'

const filterRulesToString = (rules: string) => {
  return Array.from(filterRules(rules)).join('\n')
}

export class DislikeDataManage {
  snapshotDataManage: SnapshotDataManage
  private loading: Promise<void> | null = null
  dislikeRules = ''

  constructor(snapshotDataManage: SnapshotDataManage) {
    this.snapshotDataManage = snapshotDataManage
    this.ready.catch(err => { syncLog.error('Load dislike rules failed', err) })
  }

  /** 读取失败时用到规则的操作都会失败，下次用到时再读一次 */
  get ready() {
    return this.loading ??= this.load().catch(err => {
      this.loading = null
      throw err
    })
  }

  private readonly load = async() => {
    const { latest } = await this.snapshotDataManage.getSnapshotInfo()
    if (latest) this.dislikeRules = await this.snapshotDataManage.getSnapshot(latest) ?? await this.snapshotDataManage.recoverSnapshot() ?? ''
  }

  /** 丢掉没有存下来的修改，下次用到时从最新的快照重新读 */
  reload = () => {
    this.loading = null
    this.dislikeRules = ''
  }

  getDislikeRules = async(): Promise<LX.Dislike.DislikeRules> => {
    await this.ready
    return this.dislikeRules
  }

  addDislikeInfo = async(infos: LX.Dislike.DislikeMusicInfo[]) => {
    await this.ready
    this.dislikeRules = filterRulesToString(this.dislikeRules + '\n' + infos.map(info => `${info.name ?? ''}${SPLIT_CHAR.DISLIKE_NAME}${info.singer ?? ''}`).join('\n'))
    return this.dislikeRules
  }

  overwirteDislikeInfo = async(rules: string) => {
    await this.ready
    this.dislikeRules = filterRulesToString(rules)
    return this.dislikeRules
  }
}

