export type ProfileSnapshot = LX.Sync.ProfileSnapshot
export function normalizeSnapshot(value: unknown): ProfileSnapshot
export function mergeSnapshots(local: ProfileSnapshot, remote: ProfileSnapshot, base?: ProfileSnapshot | null, mode?: string, listIds?: string[]): ProfileSnapshot
export function snapshotsEqual(a: ProfileSnapshot, b: ProfileSnapshot): boolean
export function rebaseSnapshot(current: ProfileSnapshot, incoming: ProfileSnapshot, base: ProfileSnapshot, listIds?: string[]): ProfileSnapshot
export const maxIds: number
export function safeId(id: unknown): id is string
export class SnapshotSizeError extends Error {}
export function checkSnapshotSize(value: ProfileSnapshot): void
