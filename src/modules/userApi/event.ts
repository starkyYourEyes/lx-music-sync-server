import { getUserSpace } from '@/user'
import { EventEmitter } from 'events'

export class UserApiEvent extends EventEmitter {
  user_api_changed(userName: string) {
    this.emit('user_api_changed', userName)
  }

  async user_api_data_overwrite(userName: string, data: LX.Sync.UserApi.Data, isRemote: boolean = false, ownerClientId?: string | null) {
    const userSpace = getUserSpace(userName)
    await userSpace.userApiManage.overwriteUserApiData(data, ownerClientId)
    this.emit('user_api_data_overwrite', userName, data, isRemote)
    if (!isRemote) this.user_api_changed(userName)
  }
}

type EventMethods = Omit<EventType, keyof EventEmitter>
declare class EventType extends UserApiEvent {
  on<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
  once<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
  off<K extends keyof EventMethods>(event: K, listener: EventMethods[K]): this
}
export type UserApiEventType = Omit<EventType, keyof Omit<EventEmitter, 'on' | 'off' | 'once'>>
