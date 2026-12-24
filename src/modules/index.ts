import { sync as listSync } from './list'
import { sync as dislikeSync } from './dislike'
import { sync as partySync } from './party'
import * as listProfile from './listProfile'
import * as listeningTime from './listeningTime'

export const callObj = Object.assign({},
  listSync.handler,
  dislikeSync.handler,
  partySync.handler,
  listProfile.handler,
  listeningTime.handler,
)

export const modules = {
  list: listSync,
  dislike: dislikeSync,
  party: partySync,
  listProfile,
  listeningTime,
}


export { ListManage, ListEvent, type ListEventType } from './list'

export { DislikeManage, DislikeEvent, type DislikeEventType } from './dislike'
export { PartyManage, PartyEvent, partyManage, type PartyEventType } from './party'

export const featureVersion = {
  list: 1,
  listProfile: 1,
  dislike: 1,
  party: 1,
  listeningTime: 1,
} as const

export const getAdvertisedFeatures = (): LX.Sync.SupportedFeatures => {
  const features: LX.Sync.SupportedFeatures = { ...featureVersion }
  if (!listProfile.isEnabled()) delete features.listProfile
  if (!listeningTime.isEnabled()) delete features.listeningTime
  return features
}
