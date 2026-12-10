import { SYNC_CLOSE_CODE } from '@/constants'
import { getUserSpace } from '@/user'
import {
  getStableUserApiMD5,
  normalizeUserApiDataForMD5,
} from '../manage'

let unregisterLocalUserApiAction: (() => void) | null

export { getStableUserApiMD5, normalizeUserApiDataForMD5 }

export const getLocalUserApiData = async(userName: string): Promise<LX.Sync.UserApi.Data> => {
  return getUserSpace(userName).userApiManage.getUserApiData()
}

export const getLocalUserApiMD5 = async(userName: string): Promise<string> => {
  return getStableUserApiMD5(await getLocalUserApiData(userName))
}

export const getLocalUserApiStoreData = async(userName: string): Promise<LX.Sync.UserApi.StoreData> => {
  return getUserSpace(userName).userApiManage.getUserApiStoreData()
}

export const setLocalUserApiData = async(userName: string, data: LX.Sync.UserApi.Data, isRemote = true, ownerClientId?: string | null) => {
  await global.event_userApi.user_api_data_overwrite(userName, data, isRemote, ownerClientId)
}

export const handleRemoteUserApiAction = async(userName: string, action: LX.Sync.UserApi.ActionList, ownerClientId?: string | null) => {
  switch (action.action) {
    case 'user_api_data_overwrite':
      await setLocalUserApiData(userName, action.data, true, ownerClientId)
      break
    default:
      throw new Error('unknown userApi sync action')
  }
}

export const broadcastUserApiOverwrite = async(
  wss: LX.SocketServer,
  userName: string,
  data: LX.Sync.UserApi.Data,
  excludeIds: string[] = [],
) => {
  const action = {
    action: 'user_api_data_overwrite',
    data,
  } as const
  const tasks: Array<Promise<void>> = []
  for (const client of wss.clients) {
    if (
      excludeIds.includes(client.keyInfo?.clientId) ||
      client.userInfo?.name != userName ||
      !client.moduleReadys?.userApi
    ) continue
    tasks.push(client.remoteQueueUserApi.onUserApiSyncAction(action).catch(err => {
      client.close(SYNC_CLOSE_CODE.failed)
      console.log(err.message)
    }))
  }
  if (!tasks.length) return
  await Promise.all(tasks)
}

export const registerUserApiActionEvent = (
  sendAction: (userName: string, action: LX.Sync.UserApi.ActionList) => void | Promise<void>,
) => {
  const userApiChanged = (userName: string) => {
    void getLocalUserApiData(userName).then(data => {
      void sendAction(userName, {
        action: 'user_api_data_overwrite',
        data: {
          ...data,
          updatedAt: Date.now(),
        },
      })
    })
  }
  global.event_userApi.on('user_api_changed', userApiChanged)
  return () => {
    global.event_userApi.off('user_api_changed', userApiChanged)
  }
}

export const registerEvent = (wss: LX.SocketServer) => {
  unregisterEvent()
  unregisterLocalUserApiAction = registerUserApiActionEvent(async(userName, action) => {
    await broadcastUserApiOverwrite(wss, userName, action.data)
  })
}

export const unregisterEvent = () => {
  unregisterLocalUserApiAction?.()
  unregisterLocalUserApiAction = null
}
