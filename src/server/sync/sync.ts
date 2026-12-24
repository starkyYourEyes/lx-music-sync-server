import { FeaturesList } from '@/constants'
import { getAdvertisedFeatures, modules } from '@/modules'


export const sync = async(socket: LX.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
  })
  if (modules.listProfile.isEnabled()) modules.listProfile.watchConnection(socket)
  const supportedFeatures = getAdvertisedFeatures()
  const enabledFeatures = await socket.remote.getEnabledFeatures('server', supportedFeatures)

  if (disconnected) throw new Error('disconnected')
  if (supportedFeatures.listProfile && enabledFeatures.listProfile) socket.feature.listProfile = enabledFeatures.listProfile
  for (const moduleName of FeaturesList) {
    switch (moduleName) {
      case 'list':
        if (enabledFeatures.list) {
          socket.feature.list = enabledFeatures.list
          await modules.list.sync(socket).catch(_ => _)
        }
        break
      case 'listProfile':
        if (supportedFeatures.listProfile && enabledFeatures.listProfile && socket.moduleReadys.list) {
          await modules.listProfile.sync(socket).catch(error => modules.listProfile.pause(socket, error))
        }
        break
      case 'dislike':
        if (enabledFeatures.dislike) {
          socket.feature.dislike = enabledFeatures.dislike
          await modules.dislike.sync(socket).catch(_ => _)
        }
        break
      case 'party':
        if (enabledFeatures.party) {
          socket.feature.party = enabledFeatures.party
          await modules.party.sync(socket).catch(_ => _)
        }
        break
      case 'listeningTime':
        if (supportedFeatures.listeningTime && enabledFeatures.listeningTime) socket.feature.listeningTime = enabledFeatures.listeningTime
        break
    }
    if (disconnected) throw new Error('disconnected')
  }
  await socket.remote.finished()
  // 数据可能不小，又与歌单无关，不让它拖慢连接
  void modules.listeningTime.sync(socket)
}
