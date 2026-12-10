import {
  setLocalUserApiData,
  getLocalUserApiData,
  getLocalUserApiStoreData,
  getLocalUserApiMD5,
} from './localEvent'
import { SYNC_CLOSE_CODE } from '@/constants'
import { isUserApiDataInitialized } from '../manage'

const broadcastUserApiData = async(socket: LX.Socket, data: LX.Sync.UserApi.Data, excludeIds: string[] = []) => {
  const action = {
    action: 'user_api_data_overwrite',
    data,
  } as const
  const tasks: Array<Promise<void>> = []
  socket.broadcast((client) => {
    if (
      excludeIds.includes(client.keyInfo.clientId) ||
      client.userInfo?.name != socket.userInfo.name ||
      !client.moduleReadys?.userApi
    ) return
    tasks.push(client.remoteQueueUserApi.onUserApiSyncAction(action).catch(err => {
      client.close(SYNC_CLOSE_CODE.failed)
      console.log(err.message)
    }))
  })
  if (!tasks.length) return
  await Promise.all(tasks)
}

const syncUserApi = async(socket: LX.Socket) => {
  if (!socket.feature.userApi) throw new Error('userApi feature options not available')

  const [localMD5, remoteMD5] = await Promise.all([
    getLocalUserApiMD5(socket.userInfo.name),
    socket.remoteQueueUserApi.user_api_sync_get_md5(),
  ])

  if (localMD5 == remoteMD5) return

  if (!socket.keyInfo.isMobile) {
    const localData = await getLocalUserApiStoreData(socket.userInfo.name)
    const isOwner = localData.ownerClientId == socket.keyInfo.clientId
    if (isUserApiDataInitialized(localData) && !isOwner) {
      await socket.remoteQueueUserApi.user_api_sync_set_data({
        source: 'desktop',
        updatedAt: localData.updatedAt,
        apis: localData.apis,
      })
      if (!localData.ownerClientId) {
        await setLocalUserApiData(socket.userInfo.name, {
          source: 'desktop',
          updatedAt: localData.updatedAt,
          apis: localData.apis,
        }, true, socket.keyInfo.clientId)
      }
      return
    }

    const data = await socket.remoteQueueUserApi.user_api_sync_get_data()
    await setLocalUserApiData(socket.userInfo.name, data, true, socket.keyInfo.clientId)
    await broadcastUserApiData(socket, data, [socket.keyInfo.clientId])
    return
  }

  await socket.remoteQueueUserApi.user_api_sync_set_data(await getLocalUserApiData(socket.userInfo.name))
}

export const sync = async(socket: LX.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
  })

  await syncUserApi(socket)
  if (disconnected) throw new Error('disconnected')
  await socket.remoteQueueUserApi.user_api_sync_finished()
  socket.moduleReadys.userApi = true
}
