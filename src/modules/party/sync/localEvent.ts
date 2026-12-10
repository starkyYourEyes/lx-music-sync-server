import { partyManage } from '../manage'

export const registerEvent = (wss: LX.SocketServer) => {
  partyManage.registerSocketServer(wss)
}

export const unregisterEvent = () => {
  partyManage.unregisterSocketServer()
}
