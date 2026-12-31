import { isShortTaskId, resolveShortTaskId, resolveTaskId, ShortTaskIdError } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import { CachedRemoteStore } from "../store/cached-remote.js"
import { CouchDBStore } from "../store/couchdb.js"
import { RemoteHttpStore } from "../store/remote.js"
import { SplitStore, unwrapCachedRemoteStore } from "../store/split-store.js"
import { StoreUnavailableError, UnknownOpError, type Store } from "../store/types.js"
import {
  applyChangeFeedDelta,
  hydrateIndexFromRemote,
  runTier2DeltaSync,
  type TaskCacheIndex,
} from "./task-cache-sync.js"

const DEFAULT_SYNC_INTERVAL_MS = 15_000
const DEFAULT_IDLE_CUTOFF_MS = 60_000
const DEFAULT_ID_RECONCILE_INTERVAL_MS = 5 * 60_000

/** Options controlling `UiTaskCache` behavior and timings. */
export interface UiTaskCacheOptions {
  readonly store: Store
  readonly now?: () => number
  readonly enabled?: boolean
  readonly syncIntervalMs?: number
  readonly idleCutoffMs?: number
  readonly idReconcileIntervalMs?: number
}

/** Cached tasks paired with a monotonic generation counter for response memoization. */
export interface TaskSnapshot {
  readonly tasks: readonly Task[]
  readonly generation: number
}

/** Single-task lookup result bundled with the full task list needed for predecessor/blocks refs. */
export interface TaskDetailContext {
  readonly task: Task
  readonly allTasks: readonly Task[]
}

/** Task cache facade used by `rattorney ui` HTTP handlers. */
export interface UiTaskCache {
  readonly enabled: boolean
  warmUp(): void
  getSnapshot(options?: { readonly forceRefresh?: boolean }): Promise<TaskSnapshot>
  getTaskWithContext(taskKey: string): Promise<TaskDetailContext | undefined>
  getTaskForLaunch(taskKey: string): Promise<Task | undefined>
  upsertLocalTask(task: Task): void
  stop(): void
}

/** Whether `store` talks to a remote or CouchDB server where unfiltered `listTasks()` is expensive. */
export function isNetworkBackedStore(store: Store): boolean {
  const target = store instanceof SplitStore ? store.shared : store
  return target instanceof CachedRemoteStore || target instanceof RemoteHttpStore || target instanceof CouchDBStore
}

function unwrapRemoteBoard(store: Store): Store {
  const cached = unwrapCachedRemoteStore(store)
  if (cached) return cached.board
  return store instanceof SplitStore ? store.shared : store
}

function createDirectTaskCache(store: Store): UiTaskCache {
  let directGen = 0
  return {
    enabled: false,
    warmUp() {},
    async getSnapshot(): Promise<TaskSnapshot> {
      const stored = await store.listTasks()
      directGen += 1
      return { tasks: stored.map((doc) => doc.value), generation: directGen }
    },
    async getTaskWithContext(taskKey: string): Promise<TaskDetailContext | undefined> {
      const resolvedId = await resolveTaskId(store, taskKey)
      const stored = await store.listTasks()
      const allTasks = stored.map((doc) => doc.value)
      const found = allTasks.find((task) => task.id === resolvedId)
      return found ? { task: found, allTasks } : undefined
    },
    async getTaskForLaunch(taskKey: string): Promise<Task | undefined> {
      const resolvedId = await resolveTaskId(store, taskKey)
      return (await store.getTask(resolvedId))?.value
    },
    upsertLocalTask() {},
    stop() {},
  }
}

/**
 * In-process delta-synced task index for `rattorney ui`.
 *
 * Local stores (`SqliteStore`, `MemoryStore`) read directly so mutations stay immediate.
 * Network-backed stores hydrate once from `snapshot.db` (or status-indexed initial pulls) and stay
 * fresh via CouchDB `_changes` (`changesSince`) when supported, or fast active-status + targeted
 * `ids` delta pulls + periodic `listTaskIds()` reconciliation.
 */
export function createUiTaskCache(options: UiTaskCacheOptions): UiTaskCache {
  const { store } = options
  const now = options.now ?? (() => Date.now())
  const enabled = options.enabled ?? isNetworkBackedStore(store)
  if (!enabled) return createDirectTaskCache(store)

  const syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS
  const idleCutoffMs = options.idleCutoffMs ?? DEFAULT_IDLE_CUTOFF_MS
  const idReconcileIntervalMs = options.idReconcileIntervalMs ?? DEFAULT_ID_RECONCILE_INTERVAL_MS
  const cachedRemote = unwrapCachedRemoteStore(store)
  const board = unwrapRemoteBoard(store)

  const tasksById = new Map<string, Task>()
  const signaturesById = new Map<string, string>()
  let cachedList: Task[] | undefined
  let generation = 0
  let hydrated = false
  let hydratingPromise: Promise<void> | undefined
  let syncInFlight: Promise<void> | undefined
  let cursor: string | undefined
  let changesFeedState: "unknown" | "yes" | "no" = board.changesSince ? "unknown" : "no"
  let lastSyncMs = 0
  let lastIdReconcileMs = 0
  let lastActivityMs = now()

  const index: TaskCacheIndex = {
    board,
    ...(cachedRemote ? { cachedRemote } : {}),
    tasksById,
    now,
    touchMutation() {
      cachedList = undefined
      generation += 1
    },
    upsertTask(task: Task): boolean {
      const sig = JSON.stringify(task)
      if (signaturesById.get(task.id) === sig) return false
      tasksById.set(task.id, task)
      signaturesById.set(task.id, sig)
      return true
    },
    deleteTask(id: string): boolean {
      if (!tasksById.has(id)) return false
      tasksById.delete(id)
      signaturesById.delete(id)
      return true
    },
    pendingOutboxIds(): Set<string> {
      const ids = new Set<string>()
      if (!cachedRemote) return ids
      for (const entry of cachedRemote.cache.outbox.list({ dbs: ["tasks"] })) {
        if (entry.state === "pending") ids.add(entry.recordId)
      }
      return ids
    },
    overlayPendingOutbox(): boolean {
      if (!cachedRemote) return false
      let changed = false
      for (const entry of cachedRemote.cache.outbox.list({ dbs: ["tasks"] })) {
        if (entry.state === "pending" && index.upsertTask(entry.latest as Task)) changed = true
      }
      return changed
    },
    getCursor: () => cursor,
    setCursor(next: string) {
      cursor = next
    },
  }

  const currentTasks = (): readonly Task[] => {
    if (!cachedList) cachedList = [...tasksById.values()]
    return cachedList
  }

  const syncNow = async (opts: { force?: boolean; reconcileIds?: boolean } = {}): Promise<void> => {
    if (syncInFlight) return await syncInFlight
    if (!opts.force && lastSyncMs > 0 && now() - lastSyncMs < syncIntervalMs) return

    const run = (async (): Promise<void> => {
      try {
        if (changesFeedState !== "no" && board.changesSince) {
          try {
            if (cursor !== undefined) {
              const feed = await board.changesSince("tasks", cursor)
              changesFeedState = "yes"
              applyChangeFeedDelta(index, feed)
              lastSyncMs = now()
              return
            }
            if (changesFeedState === "unknown") {
              const liveTip = await board.changesSince("tasks", "now")
              changesFeedState = "yes"
              const res = await runTier2DeltaSync(index, true)
              if (res.reconciled) lastIdReconcileMs = now()
              applyChangeFeedDelta(index, { cursor: liveTip.cursor, results: [] })
              lastSyncMs = now()
              return
            }
          } catch (err) {
            if (err instanceof UnknownOpError) changesFeedState = "no"
            else throw err
          }
        }
        const dueForReconcile =
          Boolean(opts.reconcileIds) || lastIdReconcileMs === 0 || now() - lastIdReconcileMs >= idReconcileIntervalMs
        const res = await runTier2DeltaSync(index, dueForReconcile)
        if (res.reconciled) lastIdReconcileMs = now()
        lastSyncMs = now()
      } catch (err) {
        if (err instanceof StoreUnavailableError) {
          if (index.overlayPendingOutbox()) index.touchMutation()
          return
        }
        throw err
      }
    })()

    syncInFlight = run
    try {
      await run
    } finally {
      if (syncInFlight === run) syncInFlight = undefined
    }
  }

  const ensureHydrated = async (skipBgSync = false): Promise<void> => {
    if (hydrated) return
    if (hydratingPromise) return await hydratingPromise
    hydratingPromise = (async (): Promise<void> => {
      if (cachedRemote) {
        const snapshotDocs = cachedRemote.cache.readDocs<Task>("tasks", () => true)
        cursor = cachedRemote.snapshot.cursor("tasks")
        if (snapshotDocs.length > 0) {
          for (const doc of snapshotDocs) index.upsertTask(doc.value)
          index.touchMutation()
          hydrated = true
          if (!skipBgSync) void syncNow({ force: true, reconcileIds: true }).catch(() => {})
          return
        }
      }
      changesFeedState = await hydrateIndexFromRemote(index, changesFeedState)
      hydrated = true
      lastSyncMs = now()
      lastIdReconcileMs = now()
    })()
    try {
      await hydratingPromise
    } finally {
      hydratingPromise = undefined
    }
  }

  const resolveKeyFromCache = async (taskKey: string): Promise<string> => {
    const trimmed = taskKey.trim()
    if (!isShortTaskId(trimmed)) return trimmed
    const resolved = resolveShortTaskId([...currentTasks()], trimmed)
    if (resolved.ok && resolved.id) return resolved.id
    if (resolved.message?.includes("names ")) throw new ShortTaskIdError(resolved.message)
    return await resolveTaskId(store, trimmed)
  }

  const timer =
    syncIntervalMs > 0
      ? setInterval(() => {
          if (hydrated && now() - lastActivityMs <= idleCutoffMs) void syncNow().catch(() => {})
        }, syncIntervalMs)
      : undefined
  timer?.unref()

  return {
    enabled: true,
    warmUp() {
      void ensureHydrated(false).catch(() => {})
    },
    async getSnapshot(opts = {}): Promise<TaskSnapshot> {
      lastActivityMs = now()
      await ensureHydrated(Boolean(opts.forceRefresh))
      if (opts.forceRefresh) await syncNow({ force: true, reconcileIds: true })
      else if (now() - lastSyncMs >= syncIntervalMs) void syncNow().catch(() => {})
      return { tasks: currentTasks(), generation }
    },
    async getTaskWithContext(taskKey: string): Promise<TaskDetailContext | undefined> {
      lastActivityMs = now()
      await ensureHydrated(false)
      const resolvedId = await resolveKeyFromCache(taskKey)
      let task = tasksById.get(resolvedId)
      try {
        const fresh = await store.getTask(resolvedId)
        if (fresh) {
          task = fresh.value
          if (index.upsertTask(fresh.value)) index.touchMutation()
        } else if (fresh === undefined && !index.pendingOutboxIds().has(resolvedId)) {
          if (index.deleteTask(resolvedId)) index.touchMutation()
          task = undefined
        }
      } catch (err) {
        if (!(err instanceof StoreUnavailableError) || !task) throw err
      }
      return task ? { task, allTasks: currentTasks() } : undefined
    },
    async getTaskForLaunch(taskKey: string): Promise<Task | undefined> {
      return (await this.getTaskWithContext(taskKey))?.task
    },
    upsertLocalTask(task: Task): void {
      if (index.upsertTask(task)) index.touchMutation()
    },
    stop() {
      if (timer) clearInterval(timer)
    },
  }
}
