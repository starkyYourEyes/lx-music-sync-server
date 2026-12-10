declare namespace LX {
  namespace Party {
    type RoomControlMode = 'host' | 'all'

    interface OperatorInfo {
      clientId: string
      userName: string
      deviceName: string
      displayName: string
    }

    interface Member {
      clientId: string
      userName: string
      deviceName: string
      displayName: string
      isHost: boolean
      isOnline: boolean
      isReady: boolean
      isLoading: boolean
      joinedAt: number
      lastSeenAt: number
    }

    interface QueueItem {
      id: string
      musicInfo: LX.Music.MusicInfo
      addedAt: number
      requestedBy: OperatorInfo
    }

    interface QueueItemInput {
      id?: string
      musicInfo: LX.Music.MusicInfo
    }

    interface PlaybackState {
      currentMusic: LX.Music.MusicInfo | null
      currentIndex: number
      queue: QueueItem[]
      playing: boolean
      progress: number
      progressAt: number
      duration: number | null
      rate: number
      version: number
      updatedAt: number
      operator: OperatorInfo | null
    }

    interface RoomSettings {
      controlMode: RoomControlMode
      maxMembers: number
      hasPassword: boolean
    }

    interface RoomSnapshot {
      roomId: string
      roomCode: string
      name: string
      ownerClientId: string
      members: Member[]
      settings: RoomSettings
      playback: PlaybackState
      createdAt: number
      updatedAt: number
    }

    interface RoomSummary {
      roomId: string
      roomCode: string
      name: string
      ownerClientId: string
      ownerName: string
      memberCount: number
      onlineCount: number
      maxMembers: number
      hasPassword: boolean
      controlMode: RoomControlMode
      currentMusic: LX.Music.MusicInfo | null
      playing: boolean
    }

    interface RoomResolveParams {
      roomId?: string
      roomCode?: string
    }

    interface RoomCreateParams {
      name?: string
      roomCode?: string
      password?: string
      controlMode?: RoomControlMode
      maxMembers?: number
      displayName?: string
    }

    interface RoomJoinParams extends RoomResolveParams {
      password?: string
      displayName?: string
    }

    interface RoomUpdateParams {
      name?: string
      password?: string | null
      controlMode?: RoomControlMode
      maxMembers?: number
    }

    interface MemberUpdateParams {
      displayName?: string
      isReady?: boolean
      isLoading?: boolean
    }

    type MemberPresenceUpdate = MemberUpdateParams

    interface PlaybackUpdateParams {
      currentMusic?: LX.Music.MusicInfo | null
      currentIndex?: number
      playing?: boolean
      progress?: number
      progressAt?: number
      duration?: number | null
      rate?: number
      queue?: QueueItemInput[]
    }

    interface QueueMoveParams {
      id: string
      position: number
    }
  }
}
