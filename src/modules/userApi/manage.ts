import { toMD5 } from '@/utils'
import { type UserDataManage } from '@/user'
import { UserApiDataManage } from './userApiDataManage'

export const normalizeUserApiDataForMD5 = (data: LX.Sync.UserApi.Data) => ({
  source: 'desktop',
  apis: data.apis.map(api => ({
    id: api.id,
    name: api.name,
    description: api.description,
    author: api.author,
    homepage: api.homepage,
    version: api.version,
    allowShowUpdateAlert: api.allowShowUpdateAlert,
    scriptEncoding: api.scriptEncoding,
    script: api.script,
  })),
})

export const getStableUserApiMD5 = (data: LX.Sync.UserApi.Data): string => {
  return toMD5(JSON.stringify(normalizeUserApiDataForMD5(data)))
}

export const isUserApiDataInitialized = (data: LX.Sync.UserApi.Data | LX.Sync.UserApi.StoreData): boolean => {
  return data.updatedAt > 0 || data.apis.length > 0 || ('ownerClientId' in data && !!data.ownerClientId)
}

export class UserApiManage {
  userApiDataManage: UserApiDataManage

  constructor(userDataManage: UserDataManage) {
    this.userApiDataManage = new UserApiDataManage(userDataManage)
  }

  getUserApiData = async() => {
    return this.userApiDataManage.getUserApiData()
  }

  getUserApiStoreData = async() => {
    return this.userApiDataManage.getUserApiStoreData()
  }

  overwriteUserApiData = async(data: LX.Sync.UserApi.Data, ownerClientId?: string | null) => {
    return this.userApiDataManage.overwriteUserApiData(data, ownerClientId)
  }

  updateOwnerClientId = async(ownerClientId: string | null) => {
    return this.userApiDataManage.updateOwnerClientId(ownerClientId)
  }

  getCurrentUserApiInfoKey = async() => {
    return getStableUserApiMD5(await this.getUserApiData())
  }
}
