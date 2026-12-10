export type ProfileSnapshot = LX.Sync.ProfileSnapshot
export function normalizeSnapshot(value: unknown): ProfileSnapshot
export function mergeSnapshots(local: ProfileSnapshot, remote: ProfileSnapshot, base?: ProfileSnapshot | null, mode?: string): ProfileSnapshot
export function snapshotsEqual(a: ProfileSnapshot, b: ProfileSnapshot): boolean
export function rebaseSnapshot(current: ProfileSnapshot, incoming: ProfileSnapshot, base: ProfileSnapshot): ProfileSnapshot
