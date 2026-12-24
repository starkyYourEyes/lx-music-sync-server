// 这个文件导出的方法将暴露给客户端调用，第一个参数固定为当前 socket 对象
// import { throttle } from '@common/utils/common'
// import { sendSyncActionList } from '@main/modules/winMain'
// import { SYNC_CLOSE_CODE } from '@/constants'
import { getUserSpace } from '@/user'
import relay from './relay'
// import { encryptMsg } from '@/utils/tools'

// let wss: LX.SocketServer | null
// let removeListener: (() => void) | null

// type listAction = 'list:action'

const handleListAction = async(userName: string, param: LX.Sync.Dislike.ActionList) => {
  console.log('handleListAction', userName, param.action)
  switch (param.action) {
    case 'dislike_data_overwrite':
      await global.event_dislike.dislike_data_overwrite(userName, param.data, true)
      break
    case 'dislike_music_add':
      await global.event_dislike.dislike_music_add(userName, param.data, true)
      break
    case 'dislike_music_clear':
      await global.event_dislike.dislike_music_clear(userName, true)
      break
    default:
      throw new Error('unknown dislike sync action')
  }
  const userSpace = getUserSpace(userName)
  let key = userSpace.dislikeManage.createSnapshot()
  return key
}
const handler: LX.Sync.ServerSyncHandlerDislikeActions<LX.Socket> = {
  async onDislikeSyncAction(socket, action) {
    if (!await relay.isFinished(socket)) return
    const key = await handleListAction(socket.userInfo.name, action)
    console.log(key)
    await relay.recordSender(socket, key)
    relay.broadcast(socket, action, key)
  },
}

export default handler
