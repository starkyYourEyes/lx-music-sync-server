// import { SYNC_CLOSE_CODE } from '@/constants'
import { TRANS_MODE } from '@/constants'
import { getUserSpace } from '@/user'
import { filterRules } from '../utils'
import relay from './relay'
// import { LIST_IDS } from '@common/constants'

// type ListInfoType = LX.List.UserListInfoFull | LX.List.MyDefaultListInfoFull | LX.List.MyLoveListInfoFull

// let wss: LX.SocketServer | null
let syncingId: string | null = null
const wait = async(time = 1000) => await new Promise((resolve, reject) => setTimeout(resolve, time))


const getRemoteListData = async(socket: LX.Socket): Promise<LX.Dislike.DislikeRules> => {
  console.log('getRemoteListData')
  return (await socket.remoteQueueDislike.dislike_sync_get_list_data()) ?? ''
}

const getRemoteDataMD5 = async(socket: LX.Socket): Promise<string> => {
  return socket.remoteQueueDislike.dislike_sync_get_md5()
}

/** 要合并时，等设备的数据传完再取：上传要等一会儿，早取的话会漏掉这期间别处的修改 */
const getLocalListData = async(socket: LX.Socket): Promise<LX.Dislike.DislikeRules> => {
  return getUserSpace(socket.userInfo.name).dislikeManage.getDislikeRules()
}
const getSyncMode = async(socket: LX.Socket): Promise<LX.Sync.List.SyncMode> => {
  const mode = await socket.remoteQueueDislike.dislike_sync_get_sync_mode()
  return TRANS_MODE[mode] ?? 'cancel'
}

const finishedSync = async(socket: LX.Socket) => {
  await socket.remoteQueueDislike.dislike_sync_finished()
}


/** 服务端当前数据的快照，之后别处的修改等这台设备同步完再发给它 */
const takeSnapshot = async(socket: LX.Socket) => {
  const key = await getUserSpace(socket.userInfo.name).dislikeManage.createSnapshot()
  relay.hold(socket)
  return key
}

const setLocalList = async(socket: LX.Socket, listData: LX.Dislike.DislikeRules) => {
  await global.event_dislike.dislike_data_overwrite(socket.userInfo.name, listData, true)
  return takeSnapshot(socket)
}

const updateSnapshotKey = async(socket: LX.Socket, key: string) => {
  await getUserSpace(socket.userInfo.name).dislikeManage.updateDeviceSnapshotKey(socket.keyInfo.clientId, key)
}
const setRemotelList = async(socket: LX.Socket, listData: LX.Dislike.DislikeRules, key: string): Promise<void> => {
  await socket.remoteQueueDislike.dislike_sync_set_list_data(listData)
  await updateSnapshotKey(socket, key)
}
/** 把服务端的新数据发给所有设备。要同时发出去，有先后的话，别处接着做的修改会先到，再被这份数据盖掉 */
const sendListData = async(socket: LX.Socket, listData: LX.Dislike.DislikeRules, key: string, requiredUpdateRemoteListData = true) => {
  relay.broadcast(socket, { action: 'dislike_data_overwrite', data: listData }, key)
  if (requiredUpdateRemoteListData) await setRemotelList(socket, listData, key)
  else await updateSnapshotKey(socket, key)
}


const mergeList = (socket: LX.Socket, sourceListData: LX.Dislike.DislikeRules, targetListData: LX.Dislike.DislikeRules): LX.Dislike.DislikeRules => {
  return Array.from(filterRules(sourceListData + '\n' + targetListData)).join('\n')
}

const handleMergeListData = async(socket: LX.Socket): Promise<[LX.Dislike.DislikeRules, boolean, boolean]> => {
  const mode: LX.Sync.List.SyncMode = await getSyncMode(socket)

  if (mode == 'cancel') throw new Error('cancel')
  const remoteListData = await getRemoteListData(socket)
  const localListData = await getLocalListData(socket)
  console.log('handleMergeListData', 'remoteListData, localListData')
  let listData: LX.Dislike.DislikeRules
  let requiredUpdateLocalListData = true
  let requiredUpdateRemoteListData = true
  switch (mode) {
    case 'merge_local_remote':
      listData = mergeList(socket, localListData, remoteListData)
      break
    case 'merge_remote_local':
      listData = mergeList(socket, remoteListData, localListData)
      break
    case 'overwrite_local_remote':
      listData = localListData
      requiredUpdateLocalListData = false
      break
    case 'overwrite_remote_local':
      listData = remoteListData
      requiredUpdateRemoteListData = false
      break
    // case 'none': return null
    // case 'cancel':
    default: throw new Error('cancel')
  }
  return [listData, requiredUpdateLocalListData, requiredUpdateRemoteListData]
}

const handleSyncList = async(socket: LX.Socket) => {
  const remoteListData = await getRemoteListData(socket)
  const localListData = await getLocalListData(socket)
  console.log('handleSyncList', 'remoteListData, localListData')
  console.log('localListData', localListData.length)
  console.log('remoteListData', remoteListData.length)
  if (localListData.length) {
    if (remoteListData.length) {
      const [mergedList, requiredUpdateLocalListData, requiredUpdateRemoteListData] = await handleMergeListData(socket)
      console.log('handleMergeListData', 'mergedList', requiredUpdateLocalListData, requiredUpdateRemoteListData)
      if (requiredUpdateLocalListData) {
        const key = await setLocalList(socket, mergedList)
        await sendListData(socket, mergedList, key, requiredUpdateRemoteListData)
      } else {
        await setRemotelList(socket, mergedList, await takeSnapshot(socket))
      }
    } else {
      await setRemotelList(socket, localListData, await takeSnapshot(socket))
    }
  } else if (remoteListData.length) {
    const key = await setLocalList(socket, remoteListData)
    await sendListData(socket, remoteListData, key, false)
  } else {
    await updateSnapshotKey(socket, await takeSnapshot(socket))
  }
}

const mergeDataFromSnapshot = (
  sourceList: LX.Dislike.DislikeRules,
  targetList: LX.Dislike.DislikeRules,
  snapshotList: LX.Dislike.DislikeRules,
): LX.Dislike.DislikeRules => {
  const removedRules = new Set<string>()
  const sourceRules = filterRules(sourceList)
  const targetRules = filterRules(targetList)

  if (snapshotList) {
    const snapshotRules = filterRules(snapshotList)
    for (const m of snapshotRules.values()) {
      if (!sourceRules.has(m) || !targetRules.has(m)) removedRules.add(m)
    }
  }
  return Array.from(new Set(Array.from([...sourceRules, ...targetRules]).filter((rule) => {
    return !removedRules.has(rule)
  }))).join('\n')
}
const checkListLatest = async(socket: LX.Socket) => {
  const remoteListMD5 = await getRemoteDataMD5(socket)
  const userSpace = getUserSpace(socket.userInfo.name)
  const userCurrentListInfoKey = await userSpace.dislikeManage.getDeviceCurrentSnapshotKey(socket.keyInfo.clientId)
  const currentListInfoKey = await takeSnapshot(socket)
  const latest = remoteListMD5 == currentListInfoKey
  if (latest && userCurrentListInfoKey != currentListInfoKey) await userSpace.dislikeManage.updateDeviceSnapshotKey(socket.keyInfo.clientId, currentListInfoKey)
  return latest
}

const handleMergeListDataFromSnapshot = async(socket: LX.Socket, snapshot: LX.Dislike.DislikeRules) => {
  if (await checkListLatest(socket)) return

  const remoteListData = await getRemoteListData(socket)
  const localListData = await getLocalListData(socket)
  const newDislikeData = mergeDataFromSnapshot(localListData, remoteListData, snapshot)

  const key = await setLocalList(socket, newDislikeData)
  await sendListData(socket, newDislikeData, key)
}

const syncDislike = async(socket: LX.Socket) => {
  // socket.data.snapshotFilePath = getSnapshotFilePath(socket.keyInfo)
  // console.log(socket.keyInfo)
  if (!socket.feature.dislike) throw new Error('dislike feature options not available')
  if (!socket.feature.dislike.skipSnapshot) {
    const user = getUserSpace(socket.userInfo.name)
    const userCurrentDislikeInfoKey = await user.dislikeManage.getDeviceCurrentSnapshotKey(socket.keyInfo.clientId)
    if (userCurrentDislikeInfoKey) {
      const listData = await user.dislikeManage.snapshotDataManage.getSnapshot(userCurrentDislikeInfoKey)
      if (listData) {
        console.log('handleMergeDislikeDataFromSnapshot')
        await handleMergeListDataFromSnapshot(socket, listData)
        return
      }
    }
  }
  await handleSyncList(socket)
}

export const sync = async(socket: LX.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
    if (syncingId == socket.keyInfo.clientId) syncingId = null
  })

  while (true) {
    if (disconnected) throw new Error('disconnected')
    if (!syncingId) break
    await wait()
  }

  syncingId = socket.keyInfo.clientId
  await syncDislike(socket).then(async() => {
    await finishedSync(socket)
    relay.finish(socket)
  }).finally(() => {
    relay.drop(socket)
    syncingId = null
  })
}
