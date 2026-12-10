import { SYNC_CLOSE_CODE } from '@/constants'
import { getUserSpace } from '@/user'
import { isUserApiDataInitialized } from '../manage'
import {
  handleRemoteUserApiAction,
} from './localEvent'

const handler: LX.Sync.ServerSyncHandlerUserApiActions<LX.Socket> = {
  async onUserApiSyncAction(socket, action) {
    if (!socket.moduleReadys?.userApi) return
    if (socket.keyInfo.isMobile) return
    const userSpace = getUserSpace(socket.userInfo.name)
    const localData = await userSpace.userApiManage.getUserApiStoreData()
    if (isUserApiDataInitialized(localData) && localData.ownerClientId != socket.keyInfo.clientId) return
    await handleRemoteUserApiAction(socket.userInfo.name, action, socket.keyInfo.clientId)
    const currentUserName = socket.userInfo.name
    const currentId = socket.keyInfo.clientId
    socket.broadcast((client) => {
      if (
        client.keyInfo.clientId == currentId ||
        !client.moduleReadys?.userApi ||
        client.userInfo.name != currentUserName
      ) return
      void client.remoteQueueUserApi.onUserApiSyncAction(action).catch(err => {
        client.close(SYNC_CLOSE_CODE.failed)
        console.log(err.message)
      })
    })
  },
}

export default handler
