import type { MessageRecord } from "../../core/model.js"
import { StoreUnavailableError, type CommitLedgerEntry, type StoreHealth, type StoredDoc } from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import {
  collectUniqueOutboxItems,
  Outbox,
  SHARED_OUTBOX_DBS,
  type OfflineDb,
  type OutboxEntry,
  type OutboxOp,
} from "./outbox.js"
import { SnapshotCache, type DocumentDb } from "./snapshot.js"
import { OfflineCache } from "./cache.js"
import { OutageMarker, type OutageListener } from "./outage-marker.js"
import { activeCheckoutDir, activeCheckoutKey } from "./checkout-context.js"
import { locateRequestCheckout, locateSessionCheckout, type LocatedCheckout } from "./session-locator.js"
import {
  defaultCacheRoot,
  fingerprint,
  listCheckoutKeys,
  pruneEmptyCheckoutDirs,
  resolveCheckoutKey,
  resolveLayout,
  type CacheLayout,
} from "./paths.js"
import { agentSessionOf } from "../../core/agent-session.js"

/** How long the store keeps answering from the cache before it tries the board again. */
const RETRY_MS = 30_000

export interface CachedStoreOptions {
  /** The store of the board - the cache wraps it and never hides it. */
  remote: RemoteHttpStore
  /** The root of the cache; the default is the cache home of the environment. */
  cacheDir?: string
  /** The identity of the checkout - the outbox and the offline approvals live under it. */
  checkoutKey?: string
  /** The session that writes the entries; a parked conflict names it. */
  sessionId?: string
  /** The clock - a test can freeze it. */
  now?: () => Date
  /** Automatically drain pending outbox entries when a board call succeeds (default true). */
  autoSync?: boolean
  /** Hears the start and the end of an outage of the board - once each, across all runs. */
  outage?: OutageListener
}

/**
 * The mechanics of the cache in front of the board.
 *
 * The board is the only authority. The cache holds two things and nothing else: a snapshot
 * of what the board said (a read cache, stale by definition) and an outbox of the writes
 * that are not on the board yet (durable, and the only place a write survives an outage).
 *
 * Online the store is the board: every read and every write goes through and the cache is
 * filled on the way. When the board is unreachable the snapshot answers the reads, marked
 * as stale, and the writes wait in the outbox until the sync hands them over.
 */
export abstract class CachedStoreBase {
  readonly endpoint: string

  protected readonly remote: RemoteHttpStore
  protected readonly sessionId: string
  protected readonly now: () => Date
  protected readonly isCheckoutPinned: boolean
  protected readonly autoSyncEnabled: boolean
  private readonly cacheRoot: string
  private readonly serviceKey: string
  private readonly defaultCheckoutKey: string
  private readonly snapshotCache: SnapshotCache
  private readonly cachesByKey = new Map<string, OfflineCache>()
  private readonly checkoutKeysByDir = new Map<string, string>()
  /** Until when the store answers from the cache without trying the board. */
  private offlineUntil = 0
  private readonly outageMarker: OutageMarker
  private readonly outageListener: OutageListener | undefined

  constructor(options: CachedStoreOptions) {
    this.remote = options.remote
    this.endpoint = options.remote.endpoint
    this.cacheRoot = options.cacheDir?.trim() || defaultCacheRoot()
    this.serviceKey = fingerprint(options.remote.endpoint)
    this.outageMarker = new OutageMarker(`${this.cacheRoot}/outage-${this.serviceKey}`, () => this.now())
    this.outageListener = options.outage
    const explicitKey = options.checkoutKey?.trim()
    this.isCheckoutPinned = Boolean(explicitKey)
    this.defaultCheckoutKey = explicitKey || resolveCheckoutKey()
    const defaultLayout = resolveLayout({
      root: this.cacheRoot,
      serviceKey: this.serviceKey,
      checkoutKey: this.defaultCheckoutKey,
    })
    this.snapshotCache = new SnapshotCache(defaultLayout.snapshotDir)
    this.cachesByKey.set(
      this.defaultCheckoutKey,
      new OfflineCache(
        defaultLayout,
        this.snapshotCache,
        new Outbox(defaultLayout.outboxDir, defaultLayout.sharedOutboxDir),
      ),
    )
    this.sessionId =
      options.sessionId?.trim() ||
      agentSessionOf() ||
      "unknown"
    this.now = options.now ?? (() => new Date())
    this.autoSyncEnabled = options.autoSync !== false
  }

  /** Resolve or reuse the `OfflineCache` of one checkout key, sharing the service snapshot. */
  protected cacheForKey(checkoutKey: string): OfflineCache {
    const existing = this.cachesByKey.get(checkoutKey)
    if (existing) return existing
    const layout = resolveLayout({
      root: this.cacheRoot,
      serviceKey: this.serviceKey,
      checkoutKey,
    })
    const created = new OfflineCache(
      layout,
      this.snapshotCache,
      new Outbox(layout.outboxDir, layout.sharedOutboxDir),
    )
    this.cachesByKey.set(checkoutKey, created)
    return created
  }

  /** Resolve the checkout key of a working directory, caching the git lookup per directory. */
  protected checkoutKeyForDir(dir: string): string {
    const existing = this.checkoutKeysByDir.get(dir)
    if (existing) return existing
    const key = resolveCheckoutKey(dir)
    this.checkoutKeysByDir.set(dir, key)
    return key
  }

  /** The durable cache for the active checkout (or the constructor's checkout if pinned). */
  get cache(): OfflineCache {
    if (!this.isCheckoutPinned) {
      const activeKey = activeCheckoutKey()
      if (activeKey) return this.cacheForKey(activeKey)
      const activeDir = activeCheckoutDir()
      if (activeDir) return this.cacheForKey(this.checkoutKeyForDir(activeDir))
    }
    return this.cacheForKey(this.defaultCheckoutKey)
  }

  /** Locate the checkout locker holding the newest pending record for `sessionId`. */
  findSessionCheckout(sessionId: string): LocatedCheckout | undefined {
    if (this.isCheckoutPinned || !sessionId) return undefined
    return locateSessionCheckout(this.cacheRoot, sessionId)
  }

  /** Locate the checkout locker holding a pending record containing `requestId`. */
  findRequestCheckout(requestId: string): LocatedCheckout | undefined {
    if (this.isCheckoutPinned || !requestId) return undefined
    return locateRequestCheckout(this.cacheRoot, requestId)
  }

  /** The layout of the active checkout cache. */
  get layout(): CacheLayout {
    return this.cache.layout
  }

  /**
   * Every checkout cache present under the cache root, starting with the active checkout.
   *
   * Used by `rattorney sync`, `conflict list/resolve`, and `store health` so writes queued
   * in other checkouts - including worktrees deleted by offline landing - are never stranded.
   */
  listAllCaches(): OfflineCache[] {
    const active = this.cache
    const seen = new Set<string>([active.layout.checkoutDir])
    const all: OfflineCache[] = [active]
    for (const key of listCheckoutKeys(this.cacheRoot)) {
      const candidate = this.cacheForKey(key)
      if (seen.has(candidate.layout.checkoutDir)) continue
      seen.add(candidate.layout.checkoutDir)
      all.push(candidate)
    }
    return all
  }

  /**
   * Move one session's pending offline request and ledger entries when the session changes checkouts.
   *
   * OpenCode creates a session in the primary checkout, moves it into a worktree after the
   * first prompt, and moves it back to the primary checkout after offline landing deletes the
   * worktree. Migrating that session's own pending records keeps its request contract and
   * conclusion->ledger dependency chain intact across moves without touching other sessions.
   */
  migrateSessionOutbox(fromDir: string, toDir: string, sessionId: string): number {
    if (this.isCheckoutPinned || !sessionId) return 0
    const fromKey = this.checkoutKeyForDir(fromDir)
    const toKey = this.checkoutKeyForDir(toDir)
    if (fromKey === toKey) return 0
    const fromCache = this.cacheForKey(fromKey)
    const toCache = this.cacheForKey(toKey)
    let moved = 0
    for (const entry of fromCache.outbox.list()) {
      if (entry.state !== "pending") continue
      // Shared outbox databases live in one workstation-wide directory across all checkouts,
      // so moving them between two checkouts is a no-op (and removing afterwards would delete them).
      if (SHARED_OUTBOX_DBS.has(entry.db)) continue
      const belongs =
        (entry.db === "requests" && (entry.latest as MessageRecord | undefined)?.session === sessionId) ||
        (entry.db === "approvals" && (entry.latest as CommitLedgerEntry | undefined)?.sessionId === sessionId)
      if (!belongs) continue
      const existing = toCache.outbox.get(entry.db, entry.recordId)
      toCache.outbox.put({
        ...entry,
        base: existing ? existing.base : entry.base,
        seq: existing ? existing.seq : toCache.outbox.nextSeq(),
      })
      fromCache.outbox.remove(entry.db, entry.recordId)
      moved += 1
    }
    if (moved > 0) toCache.linkDependencies()
    return moved
  }

  /** The board behind the cache - the sync and the tests need it. */
  get board(): RemoteHttpStore {
    return this.remote
  }

  /** The snapshot of the board, shared by every checkout of the service. */
  get snapshot(): SnapshotCache {
    return this.snapshotCache
  }

  /** The outbox of this checkout - the writes that are not on the board yet. */
  get outbox(): Outbox {
    return this.cache.outbox
  }

  /**
   * Whether the store is answering from the cache right now: the latch runs and the outage is
   * still marked - a client that hears the board again ends it for every client (SRQ-RAT-128).
   */
  get degraded(): boolean {
    return this.now().getTime() < this.offlineUntil && this.outageMarker.isMarked()
  }

  /**
   * One call against the board.
   *
   * The latch keeps a session whose board is down from waiting for the timeout of every
   * single read. The latch is short: the board may come back at any moment, and the sync
   * is the moment the session looks for it.
   */
  protected async call<T>(
    fn: () => Promise<T>,
    answered: (value: T) => boolean = () => true,
    triggerAutoSync = true,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.degraded) return { ok: false }
    try {
      const value = await fn()
      // The client of the board answers an outage of its health with a value, not an error.
      if (!answered(value)) {
        this.markOffline()
        return { ok: true, value }
      }
      this.offlineUntil = 0
      const since = this.outageMarker.end()
      if (since !== undefined) this.outageListener?.ended(since)
      if (triggerAutoSync) this.onBoardAnswered()
      return { ok: true, value }
    } catch (err) {
      if (err instanceof StoreUnavailableError) {
        this.markOffline()
        return { ok: false }
      }
      throw err
    }
  }

  /** Hook invoked after any board call succeeds; subclasses use it for auto-sync on reconnect. */
  protected onBoardAnswered(): void {}

  /** Remove empty checkout cache folders left behind by drained/deleted ephemeral worktrees. */
  protected pruneEmptyCheckouts(): number {
    return pruneEmptyCheckoutDirs(this.cacheRoot)
  }

  /** Every deduplicated outbox entry across the shared outbox and all checkouts. */
  protected allUniqueOutboxEntries(): OutboxEntry[] {
    return collectUniqueOutboxItems(this.listAllCaches()).map(({ entry }) => entry)
  }

  /** Whether any checkout or shared outbox currently holds pending writes waiting to sync. */
  protected hasPendingWrites(): boolean {
    return this.allUniqueOutboxEntries().some((entry) => entry.state === "pending")
  }

  /** Hold the offline latch for a while. */
  protected markOffline(): void {
    this.offlineUntil = this.now().getTime() + RETRY_MS
    const since = this.outageMarker.begin()
    if (since !== undefined) this.outageListener?.started(since)
  }

  /** Release the offline latch: the board answered, so the store talks to it again. */
  protected releaseOffline(): void {
    this.offlineUntil = 0
  }

  /**
   * One read of one document: through the board, or from the cache.
   *
   * A document the cache does not hold is unknown, not absent: the store says so instead of
   * answering with a guess.
   */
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
          `The board ${this.endpoint} is unreachable and the offline cache holds no ${db} document ${recordId}.`,
        )
      }
      return cached
    }
    if (res.value) this.snapshot.putDoc(db as DocumentDb, recordId, res.value.value, res.value.rev)
    else this.snapshot.removeDoc(db as DocumentDb, recordId)
    return this.cache.overlayDoc(db, recordId, res.value)
  }

  /** One write of one document: through the board, or into the outbox (keeps base rev, §10.1). */
  protected async write<T>(
    db: OfflineDb,
    recordId: string,
    op: OutboxOp,
    base: string,
    value: unknown,
    send: () => Promise<T>,
  ): Promise<T | undefined> {
    const res = await this.call(send, undefined, false)
    if (res.ok) {
      this.cache.clearPendingIfUnsent(db, recordId)
      await this.cache.learnRevision(this.remote, db, recordId)
      this.onBoardAnswered()
      return res.value
    }
    this.cache.queue(db, recordId, op, base, value, this.now().toISOString())
    return undefined
  }

  async health(): Promise<StoreHealth> {
    const res = await this.call(() => this.remote.health(), (health) => health.ok)
    // The client of the board swallows the outage and answers "not healthy" - the cache has
    // to hear it as an outage, or a session that starts during one keeps trying the board.
    const boardHealthy = res.ok && res.value.ok
    if (!boardHealthy) this.markOffline()
    const offline = this.offlineState()
    if (boardHealthy) {
      return { ...res.value, backend: "remote-cache", offline }
    }
    const why = res.ok ? "is not healthy" : "is unreachable"
    return {
      ok: false,
      backend: "remote-cache",
      endpoint: this.endpoint,
      detail: `The board ${this.endpoint} ${why} - the offline cache answers (${offline.pendingWrites} queued write(s), ${offline.parkedConflicts} parked conflict(s)).`,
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
    const entries = this.allUniqueOutboxEntries()
    const age = this.snapshot.ageSeconds("requests", this.now())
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
