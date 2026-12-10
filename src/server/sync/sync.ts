import { FeaturesList } from '@/constants'
import { featureVersion, modules } from '@/modules'


export const sync = async(socket: LX.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
  })
  const enabledFeatures = await socket.remote.getEnabledFeatures('server', featureVersion)

  if (disconnected) throw new Error('disconnected')
  for (const moduleName of FeaturesList) {
    switch (moduleName) {
      case 'list':
        if (enabledFeatures.list) {
          socket.feature.list = enabledFeatures.list
          await modules.list.sync(socket).catch(_ => _)
        }
        break
      case 'listProfile':
        if (enabledFeatures.listProfile && socket.moduleReadys.list) {
          socket.feature.listProfile = enabledFeatures.listProfile
          await modules.listProfile.sync(socket)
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
      case 'userApi':
        if (enabledFeatures.userApi) {
          socket.feature.userApi = enabledFeatures.userApi
          await modules.userApi.sync(socket).catch(_ => _)
        }
        break
    }
    if (disconnected) throw new Error('disconnected')
  }
  await socket.remote.finished()
}
