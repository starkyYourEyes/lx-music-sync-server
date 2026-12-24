import { isPlatformList } from '../list/listSyncScope'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { syncLog } from '@/utils/log4js'
import { addDeletions, containsDeletion, readDeletionFilter } from './deletions'
import { isRecord } from './profile'
import { checkSnapshotSize, maxIds, normalizeSnapshot, rebaseSnapshot, safeId, SnapshotSizeError, type ProfileSnapshot } from './snapshot'

interface SharedSnapshot { snapshot: ProfileSnapshot, mode: string }
interface StoreData {
  version: 1
  snapshot: ProfileSnapshot
  deletedIds: string[]
  clients: Record<string, SharedSnapshot>
  pendingModes?: Record<string, string>
  deletionFilter?: string
}
type ListIds = string[] | (() => Promise<string[]>)
const resolveIds = async(value: ListIds) => typeof value == 'function' ? value() : value
const directions = ['merge_local_remote', 'merge_remote_local']
const choices = [...directions, 'overwrite_local_remote', 'overwrite_remote_local', 'overwrite_local_remote_full', 'overwrite_remote_local_full']
const own = <T>(record: Record<string, T> | undefined, key: string) => record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
const empty = (): StoreData => ({ version: 1, snapshot: { version: 1, listIds: [], profiles: {} }, deletedIds: [], clients: {} })
const copySnapshot = (snapshot: ProfileSnapshot): ProfileSnapshot => ({
  version: 1,
  listIds: [...snapshot.listIds],
  profiles: Object.fromEntries(Object.entries(snapshot.profiles).map(([id, profile]) => [id, { ...profile }])),
})

function decode(raw: string): StoreData {
  const data: StoreData = JSON.parse(raw)
  if (data?.version !== 1 || !Array.isArray(data.deletedIds) || !data.deletedIds.every(id => typeof id == 'string') || !isRecord(data.clients)) throw new Error('Invalid playlist profile store')
  data.deletedIds = data.deletedIds.filter(id => !isPlatformList(id))
  data.snapshot = normalizeSnapshot(data.snapshot)
  for (const shared of Object.values(data.clients)) {
    if (!shared || !directions.includes(shared.mode)) throw new Error('Invalid shared profile mode')
    shared.snapshot = normalizeSnapshot(shared.snapshot)
  }
  if (data.pendingModes !== undefined && (!isRecord(data.pendingModes) || !Object.values(data.pendingModes).every(mode => choices.includes(mode)))) throw new Error('Invalid pending profile mode')
  return data
}

export class ProfileStore {
  private readonly filename: string
  private state?: StoreData
  private deletionBits?: Buffer
  private warnedIds = false
  private tail: Promise<unknown> = Promise.resolve()

  constructor(directory: string) {
    this.filename = path.join(directory, 'listProfiles.v1.json')
  }

  async isInitialized(): Promise<boolean> {
    await this.tail
    if (this.state) return true
    try {
      await fs.access(this.filename)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code != 'ENOENT') throw error
      return false
    }
  }

  private async load(): Promise<StoreData> {
    if (this.state) return this.state
    let raw: string
    try {
      raw = await fs.readFile(this.filename, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code != 'ENOENT') throw error
      return this.state = empty()
    }
    try {
      const data = decode(raw)
      if (data.deletionFilter !== undefined) this.deletionBits = readDeletionFilter(data.deletionFilter)
      return this.state = data
    } catch (error) {
      if (error instanceof SnapshotSizeError) throw error
      let timestamp = Date.now()
      while (true) {
        const backup = this.filename + '.corrupt-' + timestamp
        // Never replace an earlier backup, even if the clock repeats.
        try {
          await fs.access(backup)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code != 'ENOENT') throw err
          await fs.rename(this.filename, backup)
          syncLog.error('Recovered invalid playlist profile store', backup, error instanceof SyntaxError ? 'invalid JSON' : error)
          return this.state = empty()
        }
        timestamp++
      }
    }
  }

  private async commit(next: StoreData, current?: () => boolean) {
    // Collection can turn a repeated delete back into the committed state.
    const before = this.state
    if (before && before.clients === next.clients && before.pendingModes === next.pendingModes &&
      before.deletionFilter === next.deletionFilter && isDeepStrictEqual(before.deletedIds, next.deletedIds) &&
      isDeepStrictEqual(before.snapshot, next.snapshot)) return
    await fs.mkdir(path.dirname(this.filename), { recursive: true })
    const temporary = this.filename + '.' + randomUUID() + '.tmp'
    try {
      const file = await fs.open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(JSON.stringify(next), 'utf8')
        await file.sync()
      } finally { await file.close() }
      if (current && !current()) return
      await fs.rename(temporary, this.filename)
      if (this.state?.deletionFilter !== next.deletionFilter && next.deletionFilter) this.deletionBits = readDeletionFilter(next.deletionFilter)
      this.state = next
    } finally {
      await fs.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code != 'ENOENT') throw error
      })
    }
  }

  private enqueue<T>(operation: (state: StoreData) => T | Promise<T>): Promise<T> {
    const pending = this.tail.then(async() => operation(await this.load()))
    this.tail = pending.catch(() => {})
    return pending
  }

  // Select the same members regardless of playlist display order. Reserve the
  // built-in lists first, then take distinct eligible IDs in lexical order.
  private membership(listIds: string[]) {
    const valid = new Set(listIds.filter(id => safeId(id) && !isPlatformList(id)))
    const sorted = [...valid].sort()
    let eligible = sorted
    if (sorted.length > maxIds) {
      const priority = ['default', 'love'].filter(id => valid.has(id))
      eligible = [...priority, ...sorted.filter(id => !priority.includes(id))].slice(0, maxIds).sort()
    }
    const live = new Set(eligible)
    const skipped = new Set(sorted.filter(id => !live.has(id)))
    if (skipped.size || valid.size < listIds.length && listIds.some(id => !safeId(id))) this.warnSkippedIds()
    return { ids: eligible, live, skipped }
  }

  private warnSkippedIds() {
    if (this.warnedIds) return
    this.warnedIds = true
    syncLog.warn('Skipping ineligible playlist profile IDs', this.filename)
  }

  private collect(next: StoreData): StoreData {
    if (!next.deletedIds.length) return next
    const retired = new Set(next.deletedIds)
    for (const { snapshot } of Object.values(next.clients)) {
      for (const id of snapshot.listIds) retired.delete(id)
      for (const id of Object.keys(snapshot.profiles)) retired.delete(id)
      if (!retired.size) return next
    }
    const bits = addDeletions(this.deletionBits, [...retired])
    return { ...next, deletedIds: next.deletedIds.filter(id => !retired.has(id)), deletionFilter: bits.toString('base64') }
  }

  private reconcileState(state: StoreData, { ids, live, skipped }: ReturnType<ProfileStore['membership']>, removedIds: string[] = []): StoreData {
    if (removedIds.some(id => !safeId(id))) this.warnSkippedIds()
    if (!removedIds.length && !skipped.size && isDeepStrictEqual(state.snapshot.listIds, ids)) return state
    const deleted = new Set(state.deletedIds)
    for (const id of [...removedIds, ...state.snapshot.listIds]) {
      if (safeId(id) && !isPlatformList(id) && !live.has(id) && !skipped.has(id)) deleted.add(id)
    }
    for (const id of live) deleted.delete(id)
    const deletedIds = [...deleted].sort()
    const profiles = Object.fromEntries(Object.entries(state.snapshot.profiles).filter(([id]) => !deleted.has(id) && !skipped.has(id)))
    const snapshot = { ...state.snapshot, listIds: ids, profiles }
    if (isDeepStrictEqual(state.snapshot, snapshot) && isDeepStrictEqual(state.deletedIds, deletedIds)) return state
    checkSnapshotSize(snapshot)
    return { ...state, snapshot, deletedIds }
  }

  private async refresh(state: StoreData, listIds: ListIds, removedIds?: string[]) {
    const members = this.membership(await resolveIds(listIds))
    const next = this.reconcileState(state, members, removedIds)
    if (next !== state) await this.commit(this.collect(next))
    return { snapshot: copySnapshot(next.snapshot), skipped: members.skipped }
  }

  readForRound(listIds: ListIds, clientId: string) {
    return this.enqueue(async state => {
      const local = await this.refresh(state, listIds)
      const shared = own(state.clients, clientId)
      return {
        ...local,
        shared: shared && { snapshot: copySnapshot(shared.snapshot), mode: shared.mode },
        pendingMode: own(state.pendingModes, clientId),
      }
    })
  }

  getSnapshot(listIds: ListIds) {
    return this.reconcile(listIds)
  }

  reconcile(listIds: ListIds, removedIds: string[] = []): Promise<ProfileSnapshot> {
    return this.enqueue(async state => (await this.refresh(state, listIds, removedIds)).snapshot)
  }

  async apply(baseInput: unknown, proposal: unknown, listIds: ListIds, current?: () => boolean): Promise<ProfileSnapshot> {
    const base = normalizeSnapshot(baseInput)
    const incoming = normalizeSnapshot(proposal)
    return this.enqueue(async state => {
      const members = this.membership(await resolveIds(listIds))
      if (current && !current()) return copySnapshot(state.snapshot)
      let next = this.reconcileState(state, members)
      if (isDeepStrictEqual(next.snapshot, incoming)) {
        if (next !== state) await this.commit(this.collect(next), current)
        return copySnapshot(next.snapshot)
      }
      const deleted = new Set(next.deletedIds)
      const merged = rebaseSnapshot(next.snapshot, incoming, base, members.ids)
      const profiles = Object.fromEntries(Object.entries(merged.profiles).filter(([id]) =>
        !members.skipped.has(id) && !deleted.has(id) && (
          members.live.has(id) || own(next.snapshot.profiles, id) || !this.deletionBits || !containsDeletion(this.deletionBits, id)
        )))
      const snapshot = normalizeSnapshot({ version: 1, listIds: members.ids, profiles })
      if (!isDeepStrictEqual(snapshot, next.snapshot)) next = { ...next, snapshot }
      if (next !== state) await this.commit(this.collect(next), current)
      return copySnapshot(snapshot)
    })
  }

  // Keep ambiguous orphan metadata on its source until list:1 confirms membership.
  // It must never enter the server snapshot or another device's baseline.
  forPeer(applied: ProfileSnapshot, remote: ProfileSnapshot, skipped: Set<string>): ProfileSnapshot {
    const deleted = new Set(this.state?.deletedIds)
    const retained = Object.entries(remote.profiles).filter(([id]) =>
      !Object.prototype.hasOwnProperty.call(applied.profiles, id) && (skipped.has(id) || (!deleted.has(id) && this.deletionBits && containsDeletion(this.deletionBits, id))))
    if (!retained.length) return applied
    return normalizeSnapshot({ ...applied, profiles: { ...applied.profiles, ...Object.fromEntries(retained) } })
  }

  getShared(clientId: string): Promise<SharedSnapshot | undefined> {
    return this.enqueue(state => {
      const shared = own(state.clients, clientId)
      return shared && { mode: shared.mode, snapshot: copySnapshot(shared.snapshot) }
    })
  }

  setPendingMode(clientId: string, mode: string, current?: () => boolean) {
    return this.enqueue(async state => {
      if (current && !current()) return
      if (own(state.pendingModes, clientId) != mode) await this.commit({ ...state, pendingModes: { ...state.pendingModes, [clientId]: mode } }, current)
    })
  }

  acknowledge(clientId: string, snapshot: unknown, mode: string, current?: () => boolean) {
    return this.enqueue(async state => {
      if (current && !current()) return
      const shared = { snapshot: normalizeSnapshot(snapshot), mode: mode.includes('remote_local') ? 'merge_remote_local' : 'merge_local_remote' }
      let next = state
      if (!isDeepStrictEqual(own(state.clients, clientId), shared)) next = { ...state, clients: { ...state.clients, [clientId]: shared } }
      if (own(state.pendingModes, clientId)) {
        const pendingModes = { ...state.pendingModes }
        delete pendingModes[clientId]
        next = { ...next, pendingModes }
      }
      if (next !== state) await this.commit(this.collect(next), current)
    })
  }

  pruneDevices(keep: (clientId: string) => boolean) {
    return this.enqueue(async state => {
      const obsolete = [...Object.keys(state.clients), ...Object.keys(state.pendingModes ?? {})].filter(id => !keep(id))
      let next = state
      if (obsolete.length) {
        const clients = { ...state.clients }
        const pendingModes = { ...state.pendingModes }
        for (const id of obsolete) {
          delete clients[id]
          delete pendingModes[id]
        }
        next = { ...state, clients, pendingModes }
      }
      next = this.collect(next)
      if (next !== state) await this.commit(next)
    })
  }

  removeDevice(clientId: string) {
    return this.pruneDevices(id => id != clientId)
  }
}
