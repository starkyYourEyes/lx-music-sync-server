import fs from 'node:fs'
import path from 'node:path'
import { File } from '@/constants'
import { checkAndCreateDirSync } from '@/utils'
import { throttle } from '@/utils/common'
import { type UserDataManage } from '@/user'

const createDefaultUserApiData = (): LX.Sync.UserApi.Data => ({
  source: 'desktop',
  updatedAt: 0,
  apis: [],
})

const normalizeUserApiData = (data: Partial<LX.Sync.UserApi.StoreData> | null | undefined): LX.Sync.UserApi.StoreData => {
  const apis = data?.apis
  return {
    source: 'desktop',
    updatedAt: typeof data?.updatedAt == 'number' ? data.updatedAt : 0,
    apis: Array.isArray(apis) ? apis : [],
    ownerClientId: typeof data?.ownerClientId == 'string' ? data.ownerClientId : null,
  }
}

export class UserApiDataManage {
  userApiData: LX.Sync.UserApi.StoreData
  userApiFilePath: string
  private readonly saveUserApiDataThrottle: () => void

  constructor(userDataManage: UserDataManage) {
    checkAndCreateDirSync(userDataManage.userDir)
    this.userApiFilePath = path.join(userDataManage.userDir, File.userApiJSON)
    this.userApiData = createDefaultUserApiData()
    if (fs.existsSync(this.userApiFilePath)) {
      try {
        this.userApiData = normalizeUserApiData(JSON.parse(fs.readFileSync(this.userApiFilePath).toString()))
      } catch (err) {
        console.error(err)
      }
    }

    this.saveUserApiDataThrottle = throttle(() => {
      fs.writeFile(this.userApiFilePath, JSON.stringify(this.userApiData), 'utf8', (err) => {
        if (err) console.error(err)
      })
    })
  }

  getUserApiData = async(): Promise<LX.Sync.UserApi.Data> => {
    return {
      source: 'desktop',
      updatedAt: this.userApiData.updatedAt,
      apis: this.userApiData.apis.map(api => ({ ...api })),
    }
  }

  getUserApiStoreData = async(): Promise<LX.Sync.UserApi.StoreData> => {
    return {
      ...await this.getUserApiData(),
      ownerClientId: this.userApiData.ownerClientId ?? null,
    }
  }

  overwriteUserApiData = async(data: LX.Sync.UserApi.Data, ownerClientId?: string | null): Promise<LX.Sync.UserApi.Data> => {
    this.userApiData = normalizeUserApiData({
      ...data,
      ownerClientId: ownerClientId ?? this.userApiData.ownerClientId ?? null,
    })
    this.saveUserApiDataThrottle()
    return this.getUserApiData()
  }

  updateOwnerClientId = async(ownerClientId: string | null): Promise<void> => {
    this.userApiData.ownerClientId = ownerClientId
    this.saveUserApiDataThrottle()
  }
}
