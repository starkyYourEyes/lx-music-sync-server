import type WS from 'ws'

declare global {
  namespace LX {
    interface Socket extends WS.WebSocket {
      isAlive?: boolean
      isReady: boolean
      keyInfo: LX.Sync.KeyInfo
      userInfo: LX.UserConfig
      feature: LX.Sync.EnabledFeatures
      profileSyncMode?: LX.Sync.List.SyncMode
      moduleReadys: {
        list: boolean
        listProfile: boolean
        dislike: boolean
        party: boolean
        userApi: boolean
      }

      onClose: (handler: (err: Error) => (void | Promise<void>)) => () => void
      broadcast: (handler: (client: LX.Socket) => void) => void

      remote: LX.Sync.ClientSyncActions
      remoteQueueList: LX.Sync.ClientSyncListActions
      remoteQueueListProfile: LX.Sync.ClientSyncListProfileActions
      remoteQueueDislike: LX.Sync.ClientSyncDislikeActions
      remoteQueueParty: LX.Sync.ClientSyncPartyActions
      remoteQueueUserApi: LX.Sync.ClientSyncUserApiActions
    }
    type SocketServer = WS.Server<Socket>
  }
}

