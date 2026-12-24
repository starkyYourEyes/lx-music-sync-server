import { type UserDataManage } from '@/user'
import { SnapshotDataManage } from './snapshotDataManage'
import { DislikeDataManage } from './dislikeDataManage'
import { toMD5 } from '@/utils'

export class DislikeManage {
  snapshotDataManage: SnapshotDataManage
  dislikeDataManage: DislikeDataManage

  constructor(userDataManage: UserDataManage) {
    this.snapshotDataManage = new SnapshotDataManage(userDataManage)
    this.dislikeDataManage = new DislikeDataManage(this.snapshotDataManage)
  }

  createSnapshot = async() => {
    const listData = await this.getDislikeRules()
    const md5 = toMD5(listData.trim())
    const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    console.log(md5, snapshotInfo.latest)
    if (snapshotInfo.latest == md5) return md5
    try {
      // 以前存过的也要再存一次，那时的文件可能已经坏了
      await this.snapshotDataManage.saveSnapshot(md5, listData)
    } catch (err) {
      // 没存下来的修改不会发给别的设备，也就不能留着：之后的快照里会有它，别的设备会被记成已经收到了
      this.dislikeDataManage.reload()
      throw err
    }
    if (snapshotInfo.list.includes(md5)) snapshotInfo.list.splice(snapshotInfo.list.indexOf(md5), 1)
    if (snapshotInfo.latest) snapshotInfo.list.unshift(snapshotInfo.latest)
    snapshotInfo.latest = md5
    snapshotInfo.time = Date.now()
    this.snapshotDataManage.saveSnapshotInfo(snapshotInfo)
    return md5
  }

  getCurrentListInfoKey = async() => {
    const snapshotInfo = await this.snapshotDataManage.getSnapshotInfo()
    if (snapshotInfo.latest) return snapshotInfo.latest
    // snapshotInfo.latest = toMD5((await this.getDislikeRules()).trim())
    // this.snapshotDataManage.saveSnapshotInfo(snapshotInfo)
    return this.createSnapshot()
  }

  getDeviceCurrentSnapshotKey = async(clientId: string) => {
    // 最新的快照丢了时，读取的过程中会换掉设备的记录
    await this.dislikeDataManage.ready
    return this.snapshotDataManage.getDeviceCurrentSnapshotKey(clientId)
  }

  updateDeviceSnapshotKey = async(clientId: string, key: string) => {
    await this.snapshotDataManage.updateDeviceSnapshotKey(clientId, key)
  }

  removeDevice = async(clientId: string) => {
    this.snapshotDataManage.removeSnapshotInfo(clientId)
  }

  getDislikeRules = async() => {
    return await this.dislikeDataManage.getDislikeRules()
  }
}

