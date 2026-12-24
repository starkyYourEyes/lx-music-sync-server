import { modules } from '@/modules'

export const registerLocalSyncEvent = async(wss: LX.SocketServer) => {
  unregisterLocalSyncEvent()
  for (const module of Object.values(modules)) {
    if ('registerEvent' in module) module.registerEvent(wss)
  }
}

export const unregisterLocalSyncEvent = () => {
  for (const module of Object.values(modules)) {
    if ('unregisterEvent' in module) module.unregisterEvent()
  }
}
