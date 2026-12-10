declare namespace LX {
  namespace Sync {
    interface Profile {
      description?: string
      coverUrl?: string
      group?: 'mine' | 'external'
      createdAt?: number
    }
    interface ProfileSnapshot {
      version: 1
      listIds: string[]
      profiles: Record<string, Profile>
    }
    type ServerSyncListProfileActions = WarpPromiseRecord<{
      profile_sync_request: () => void
    }>
    type ClientSyncListProfileActions = WarpPromiseRecord<{
      profile_sync_get: () => ProfileSnapshot
      profile_sync_apply: (base: ProfileSnapshot, next: ProfileSnapshot) => ProfileSnapshot
      profile_sync_finished: () => void
    }>
  }
}
