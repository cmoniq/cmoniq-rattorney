import { StoreUnavailableError, type StoreHealth, type StoredDoc } from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import { Outbox, type OfflineDb, type OutboxEntry, type OutboxOp } from "./outbox.js"
import { SnapshotCache, type DocumentDb } from "./snapshot.js"
import { OfflineCache } from "./cache.js"
import { OutageGate, outageCauseFromError, type OutageCause, type OutageListener } from "./outage-marker.js"
import { defaultCacheRoot, fingerprint, resolveLayout, type CacheLayout } from "./paths.js"
import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"

export interface CachedStoreOptions {
  /** The store of the remote server - the cache wraps it and never hides it. */
  remote: RemoteHttpStore
  /** The root of the cache; the default is the cache home of the environment. */
  cacheDir?: string
  /** The session that writes the entries; a parked conflict names it. */
  sessionId?: string
  /** The clock - a test can freeze it. */
  now?: () => Date
  /** Automatically drain pending outbox entries when a board call succeeds (default true). */
  autoSync?: boolean
  /** Hears the start and the end of an outage of the remote server - once each, across all runs. */
  outage?: OutageListener
}

/**
 * Shared cache mechanics in front of the remote board for workstation-shared work items
 * (`tasks`, `incidents`, `memories`).
 *
 * Online, reads and writes talk to the remote server and refresh the snapshot. When the remote server is
 * unreachable, the snapshot answers reads and writes queue in the single workstation outbox
 * until sync replays them.
 */
export abstract class CachedStoreBase {
  readonly endpoint: string
  readonly cache: OfflineCache
  readonly layout: CacheLayout

  protected readonly remote: RemoteHttpStore
  protected readonly sessionId: string
  protected readonly now: () => Date
  protected readonly autoSyncEnabled: boolean
  private readonly outageGate: OutageGate

  constructor(options: CachedStoreOptions) {
    this.remote = options.remote
    this.endpoint = options.remote.endpoint
    const cacheRoot = options.cacheDir?.trim() || defaultCacheRoot()
    const serviceKey = fingerprint(options.remote.endpoint)
    this.outageGate = new OutageGate(
      `${cacheRoot}/outage-${serviceKey}`,
      () => this.now(),
      options.outage,
    )
    this.layout = resolveLayout({ root: cacheRoot, serviceKey })
    this.cache = new OfflineCache(
      this.layout,
      new SnapshotCache(this.layout.snapshotDir),
      new Outbox(this.layout.outboxDir),
    )
    this.sessionId = options.sessionId?.trim() || agentSessionOf() || "unknown"
    this.now = options.now ?? (() => new Date())
    this.autoSyncEnabled = options.autoSync !== false
  }

  /** The remote server behind the cache - the sync and tests need it. */
  get board(): RemoteHttpStore {
    return this.remote
  }

  /** The snapshot of the remote server, shared by every checkout of the service. */
  get snapshot(): SnapshotCache {
    return this.cache.snapshot
  }

  /** The outbox of queued work-item writes not yet on the remote server. */
  get outbox(): Outbox {
    return this.cache.outbox
  }

  /**
   * Whether the store is answering from the cache right now: the latch runs and the outage is
   * still marked - a client that hears the remote server again ends it for every client (SRQ-RAT-128).
   */
  get degraded(): boolean {
    return this.outageGate.degraded
  }

  /** ISO-8601 start time of the active shared outage while degraded, else undefined. */
  get offlineSince(): string | undefined {
    return this.outageGate.offlineSince
  }

  /**
   * One call against the remote server.
   *
   * A single failed call does not declare the machine offline: a follow-up health probe checks
   * whether the remote server is still up. If health answers ok, the single call falls back to the
   * cache without latching offline or writing the shared outage marker.
   */
  protected async call<T>(
    fn: () => Promise<T>,
    triggerAutoSync = true,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.degraded) return { ok: false }
    try {
      const value = await fn()
      this.recordBoardAnswered(triggerAutoSync)
      return { ok: true, value }
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        await this.confirmAndMarkOffline(outageCauseFromError(err))
        return { ok: false }
      }
      throw err
    }
  }

  /** Clear the offline latch and shared outage marker after any board call succeeds. */
  protected recordBoardAnswered(triggerAutoSync = true): void {
    this.outageGate.recordAnswered()
    if (triggerAutoSync) this.onBoardAnswered()
  }

  /** Probe `/store/health` before declaring an outage so one slow call never trips the machine. */
  protected async confirmAndMarkOffline(cause: OutageCause): Promise<boolean> {
    return await this.outageGate.confirmFailure((ms) => this.remote.health(ms), cause)
  }

  /** Hook invoked after any board call succeeds; subclasses use it for auto-sync on reconnect. */
  protected onBoardAnswered(): void {}

  /** Every entry currently in the shared work-item outbox. */
  protected allOutboxEntries(): OutboxEntry[] {
    return this.outbox.list()
  }

  /** Whether the outbox currently holds pending writes waiting to sync. */
  protected hasPendingWrites(): boolean {
    return this.allOutboxEntries().some((entry) => entry.state === "pending")
  }

  /** Hold the offline latch and write the shared outage marker for a confirmed outage. */
  protected markOffline(cause: OutageCause): void {
    this.outageGate.markOffline(cause)
  }

  /** Release the offline latch: the remote server answered, so the store talks to it again. */
  protected releaseOffline(): void {
    this.outageGate.releaseLatch()
  }

  /** One read of one document: through the remote server, or from the cache. */
  protected async read<T>(
    db: OfflineDb,
    recordId: string,
    send: () => Promise<StoredDoc<T> | undefined>,
  ): Promise<StoredDoc<T> | undefined> {
    const res = await this.call(send)
    if (!res.ok) {
      const cached = this.cache.readDoc<T>(db, recordId)
      if (!cached) {
        throw new StoreUnavailableError(
          `The remote server ${this.endpoint} is unreachable and the offline cache holds no ${db} document ${recordId}.`,
        )
      }
      return cached
    }
    if (res.value) this.snapshot.putDoc(db as DocumentDb, recordId, res.value.value, res.value.rev)
    else this.snapshot.removeDoc(db as DocumentDb, recordId)
    return this.cache.overlayDoc(db, recordId, res.value)
  }

  /** One write of one document through the remote server, or not at all: nothing waits in the outbox. */
  protected async writeOnline<T>(
    db: OfflineDb,
    recordId: string,
    send: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const res = await this.call(send, false)
    if (res.ok) {
      this.cache.clearPendingIfUnsent(db, recordId)
      await this.cache.learnRevision(this.remote, db, recordId)
      this.onBoardAnswered()
    }
    return res
  }

  /** One write of one document: through the remote server, or into the outbox (keeps base rev, §10.1). */
  protected async write<T>(
    db: OfflineDb,
    recordId: string,
    op: OutboxOp,
    base: string,
    value: unknown,
    send: () => Promise<T>,
  ): Promise<T | undefined> {
    const res = await this.writeOnline(db, recordId, send)
    if (res.ok) return res.value
    this.cache.queue(db, recordId, op, base, value, this.now().toISOString())
    return undefined
  }

  async health(): Promise<StoreHealth> {
    const healthy = await this.outageGate.checkHealth((ms) => this.remote.health(ms))
    if (healthy) {
      this.onBoardAnswered()
      return { ...healthy, backend: "remote-cache", offline: this.offlineState() }
    }
    const offline = this.offlineState()
    return {
      ok: false,
      backend: "remote-cache",
      endpoint: this.endpoint,
      detail: `The remote server ${this.endpoint} is unreachable - the offline cache answers (${offline.pendingWrites} queued write(s), ${offline.parkedConflicts} parked conflict(s)).`,
      offline,
    }
  }

  /** The state of the cache - what `rattorney store health` reports as the degradation. */
  offlineState(): {
    enabled: boolean
    degraded: boolean
    cacheDir: string
    snapshotAgeSeconds?: number
    pendingWrites: number
    parkedConflicts: number
  } {
    const entries = this.allOutboxEntries()
    const age = this.snapshot.ageSeconds("tasks", this.now())
    return {
      enabled: true,
      degraded: this.degraded,
      cacheDir: this.layout.root,
      ...(age !== undefined ? { snapshotAgeSeconds: age } : {}),
      pendingWrites: entries.filter((entry) => entry.state === "pending").length,
      parkedConflicts: entries.filter((entry) => entry.state === "parked").length,
    }
  }
}
