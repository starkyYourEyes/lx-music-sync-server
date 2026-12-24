// 这个文件导出的方法将暴露给客户端调用，第一个参数固定为当前 socket 对象
// import { getUserSpace } from '@/user'
import { FeaturesList } from '@/constants'
import { modules } from '@/modules'


const handler: LX.Sync.ServerSyncHandlerActions<LX.Socket> = {
  async onFeatureChanged(socket, feature) {
    // const userSpace = getUserSpace(socket.userInfo.name)
    const beforeFeature = socket.feature
    const listProfileEnabled = modules.listProfile.isEnabled()

    if (listProfileEnabled && feature.listProfile != null) beforeFeature.listProfile = feature.listProfile
    if (feature.list != null) {
      if (listProfileEnabled) modules.listProfile.stop(socket)
      beforeFeature.list = feature.list
      socket.moduleReadys.list = false
      if (feature.list) await modules.list.sync(socket).catch(_ => _)
    }
    if (listProfileEnabled && (feature.listProfile != null || feature.list != null)) {
      modules.listProfile.stop(socket)
      if (beforeFeature.listProfile && socket.moduleReadys.list) await modules.listProfile.sync(socket).catch(error => modules.listProfile.pause(socket, error))
    }

    for (const name of FeaturesList) {
      switch (name) {
        case 'list':
        case 'listProfile':
          break
        case 'dislike':
          if (feature.dislike == null) continue
          beforeFeature.dislike = feature.dislike
          socket.moduleReadys.dislike = false
          if (feature.dislike) await modules.dislike.sync(socket).catch(_ => _)
          break
        case 'party':
          if (feature.party == null) continue
          beforeFeature.party = feature.party
          socket.moduleReadys.party = false
          if (feature.party) await modules.party.sync(socket).catch(_ => _)
          break
        case 'listeningTime':
          if (feature.listeningTime == null) continue
          beforeFeature.listeningTime = feature.listeningTime
          socket.moduleReadys.listeningTime = false
          void modules.listeningTime.sync(socket)
          break
      }
    }
  },
}

export default handler
