import { sync as listSync } from './list'
import { sync as dislikeSync } from './dislike'
import { sync as partySync } from './party'
import { sync as userApiSync } from './userApi'
import * as listProfile from './listProfile'

export const callObj = Object.assign({},
  listSync.handler,
  dislikeSync.handler,
  partySync.handler,
  userApiSync.handler,
  listProfile.handler,
)

export const modules = {
  list: listSync,
  dislike: dislikeSync,
  party: partySync,
  userApi: userApiSync,
  listProfile,
}


export { ListManage, ListEvent, type ListEventType } from './list'

export { DislikeManage, DislikeEvent, type DislikeEventType } from './dislike'
export { PartyManage, PartyEvent, partyManage, type PartyEventType } from './party'
export { UserApiManage, UserApiEvent, type UserApiEventType } from './userApi'

export const featureVersion = {
  list: 1,
  listProfile: 1,
  dislike: 1,
  party: 1,
  userApi: 1,
} as const

export const getAdvertisedFeatures = (): LX.Sync.SupportedFeatures => {
  const features: LX.Sync.SupportedFeatures = { ...featureVersion }
  if (!listProfile.isEnabled()) delete features.listProfile
  return features
}
