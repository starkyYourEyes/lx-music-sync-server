import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeSnapshot, rebaseSnapshot, type ProfileSnapshot } from './snapshot'

interface SharedSnapshot { snapshot: ProfileSnapshot, mode: string }
interface StoreData {
  version: 1
  snapshot: ProfileSnapshot
  deletedIds: string[]
  clients: Record<string, SharedSnapshot>
}
type ListIds = string[] | (() => Promise<string[]>)
const resolveIds = async(value: ListIds) => typeof value == 'function' ? value() : value
const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value))
const empty = (): StoreData => ({ version: 1, snapshot: { version: 1, listIds: [], profiles: {} }, deletedIds: [], clients: {} })

export class ProfileStore {
  private readonly filename: string
  private state?: StoreData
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
    try {
      const data: StoreData = JSON.parse(await fs.readFile(this.filename, 'utf8'))
      if (data.version !== 1 || !Array.isArray(data.deletedIds) || !data.clients || typeof data.clients != 'object' || Array.isArray(data.clients)) throw new Error('Invalid playlist profile store')
      data.snapshot = normalizeSnapshot(data.snapshot)
      if (!data.deletedIds.every(id => typeof id == 'string')) throw new Error('Invalid deleted playlist IDs')
      for (const shared of Object.values(data.clients)) {
        shared.snapshot = normalizeSnapshot(shared.snapshot)
        if (!['merge_local_remote', 'merge_remote_local'].includes(shared.mode)) throw new Error('Invalid profile merge mode')
      }
      return this.state = data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code != 'ENOENT') throw error
      return this.state = empty()
    }
  }

  private async commit(next: StoreData) {
    await fs.mkdir(path.dirname(this.filename), { recursive: true })
    const temporary = `${this.filename}.${randomUUID()}.tmp`
    try {
      const file = await fs.open(temporary, 'wx', 0o600)
      try {
        await file.writeFile(JSON.stringify(next), 'utf8')
        await file.sync()
      } finally { await file.close() }
      await fs.rename(temporary, this.filename)
      this.state = next
    } finally {
      await fs.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code != 'ENOENT') throw error
      })
    }
  }

  private async transaction<T>(update: (next: StoreData) => T | Promise<T>): Promise<T> {
    const pending = this.tail.then(async() => {
      const before = await this.load()
      const next = clone(before)
      const result = await update(next)
      if (JSON.stringify(next) != JSON.stringify(before)) await this.commit(next)
      return clone(result)
    })
    this.tail = pending.catch(() => {})
    return pending
  }

  private reconcileState(next: StoreData, listIds: string[], removedIds: string[] = []) {
    const ids = normalizeSnapshot({ version: 1, listIds, profiles: {} }).listIds
    const live = new Set(ids)
    const deleted = new Set([...next.deletedIds, ...removedIds, ...next.snapshot.listIds.filter(id => !live.has(id))])
    for (const id of live) deleted.delete(id)
    next.deletedIds = [...deleted].sort()
    next.snapshot.listIds = ids
    next.snapshot.profiles = Object.fromEntries(Object.entries(next.snapshot.profiles).filter(([id]) => !deleted.has(id)))
  }

  async getSnapshot(listIds: ListIds): Promise<ProfileSnapshot> {
    return this.transaction(async next => {
      this.reconcileState(next, await resolveIds(listIds))
      return next.snapshot
    })
  }

  async reconcile(listIds: ListIds, removedIds: string[] = []): Promise<ProfileSnapshot> {
    return this.transaction(async next => {
      this.reconcileState(next, await resolveIds(listIds), removedIds)
      return next.snapshot
    })
  }

  async apply(baseInput: unknown, proposal: unknown, listIds: ListIds): Promise<ProfileSnapshot> {
    const base = normalizeSnapshot(baseInput)
    const incoming = normalizeSnapshot(proposal)
    return this.transaction(async next => {
      const ids = await resolveIds(listIds)
      this.reconcileState(next, ids)
      next.snapshot = rebaseSnapshot(next.snapshot, incoming, base)
      // list:1 is the authority for membership; a stale peer cannot revive a deleted list.
      next.snapshot.listIds = ids
      this.reconcileState(next, ids)
      return next.snapshot = normalizeSnapshot(next.snapshot)
    })
  }

  async getShared(clientId: string): Promise<SharedSnapshot | undefined> {
    return this.transaction(state => Object.prototype.hasOwnProperty.call(state.clients, clientId) ? state.clients[clientId] : undefined)
  }

  async acknowledge(clientId: string, snapshot: unknown, mode: string) {
    const normalized = normalizeSnapshot(snapshot)
    await this.transaction(next => {
      Object.defineProperty(next.clients, clientId, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {
          snapshot: normalized,
          mode: mode.includes('remote_local') ? 'merge_remote_local' : 'merge_local_remote',
        },
      })
      return null
    })
  }

  async removeDevice(clientId: string) {
    await this.transaction(next => {
      delete next.clients[clientId]
      return null
    })
  }
}
