import { isTerminalStatus, type Task, type TaskStatus } from "../core/work-model.js"
import type { CachedRemoteStore } from "../store/cached-remote.js"
import { UnknownOpError, type ChangeFeed, type Store, type StoredDoc } from "../store/types.js"

export const ACTIVE_STATUSES: readonly TaskStatus[] = ["open", "ongoing", "blocked", "backlog"]
export const TERMINAL_STATUSES: readonly TaskStatus[] = ["resolved", "declined", "dropped", "superseded"]

const IDS_BATCH_SIZE = 100

/** Mutable state owned by `UiTaskCache` and updated by sync passes. */
export interface TaskCacheIndex {
  readonly board: Store
  readonly cachedRemote?: CachedRemoteStore
  readonly tasksById: Map<string, Task>
  readonly now: () => number
  upsertTask(task: Task): boolean
  deleteTask(id: string): boolean
  pendingOutboxIds(): Set<string>
  overlayPendingOutbox(): boolean
  touchMutation(): void
  getCursor(): string | undefined
  setCursor(cursor: string): void
}

function chunkIds(ids: readonly string[], size: number): string[][] {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size))
  return chunks
}

/** Persist only changed documents into `snapshot.db` without rewriting untouched tasks. */
export function persistChangedDocs(cachedRemote: CachedRemoteStore | undefined, changedDocs: Map<string, StoredDoc<Task>>): void {
  if (!cachedRemote || changedDocs.size === 0) return
  try {
    cachedRemote.snapshot.mergeDocs("tasks", changedDocs)
  } catch {
    // Snapshot persistence is best-effort; keep serving from in-memory index.
  }
}

/** Apply an incremental CouchDB `_changes` feed delta to both memory and `snapshot.db`. */
export function applyChangeFeedDelta(index: TaskCacheIndex, feed: ChangeFeed): void {
  let changed = false
  const upserts = new Map<string, { value: Task; rev?: string }>()
  const deleted: string[] = []
  for (const entry of feed.results) {
    if (entry.deleted) {
      if (index.deleteTask(entry.id)) changed = true
      deleted.push(entry.id)
      continue
    }
    const doc = entry.doc as Task | undefined
    if (!doc || typeof doc !== "object" || doc.type !== "task") continue
    if (index.upsertTask(doc)) changed = true
    upserts.set(doc.id, { value: doc, ...(entry.rev ? { rev: entry.rev } : {}) })
  }
  index.setCursor(feed.cursor)
  if (index.cachedRemote) {
    try {
      index.cachedRemote.snapshot.applyChanges(
        "tasks",
        { upserts, deleted, cursor: feed.cursor },
        new Date(index.now()).toISOString(),
      )
    } catch {
      // Snapshot update is best-effort.
    }
  }
  if (index.overlayPendingOutbox()) changed = true
  if (changed) index.touchMutation()
}

async function fetchTasksByIds(board: Store, ids: readonly string[]): Promise<StoredDoc<Task>[]> {
  const fetched: StoredDoc<Task>[] = []
  for (const chunk of chunkIds(ids, IDS_BATCH_SIZE)) {
    fetched.push(...(await board.listTasks({ ids: chunk })))
  }
  return fetched
}

/**
 * Tier-2 delta sync for remote servers without `changesSince`:
 * queries active statuses via CouchDB's `idx-status` index, batch-fetches any previously active
 * tasks that just closed (plus missing IDs during periodic ID reconciliation), and removes deleted
 * entries — never performing an unfiltered multi-thousand-document scan.
 */
export async function runTier2DeltaSync(index: TaskCacheIndex, reconcileIds: boolean): Promise<{ reconciled: boolean }> {
  const prevActiveIds = new Set<string>()
  for (const [id, task] of index.tasksById) {
    if (!isTerminalStatus(task.status)) prevActiveIds.add(id)
  }

  const shouldReconcile = reconcileIds && typeof index.board.listTaskIds === "function"
  const [activeDocs, remoteIds] = await Promise.all([
    index.board.listTasks({ statuses: ACTIVE_STATUSES }),
    shouldReconcile ? index.board.listTaskIds!() : Promise.resolve(undefined),
  ])

  const activeIdSet = new Set<string>()
  const changedDocs = new Map<string, StoredDoc<Task>>()
  let mutated = false

  for (const doc of activeDocs) {
    activeIdSet.add(doc.value.id)
    if (index.upsertTask(doc.value)) {
      changedDocs.set(doc.value.id, doc)
      mutated = true
    }
  }

  const pendingIds = index.pendingOutboxIds()
  const newlyClosedIds = [...prevActiveIds].filter((id) => !activeIdSet.has(id) && !pendingIds.has(id))
  const missingIds = remoteIds ? remoteIds.filter((id) => !index.tasksById.has(id) && !activeIdSet.has(id)) : []
  const idsToFetch = [...new Set([...newlyClosedIds, ...missingIds])]

  if (idsToFetch.length > 0) {
    const fetchedDocs = await fetchTasksByIds(index.board, idsToFetch)
    const returnedSet = new Set<string>()
    for (const doc of fetchedDocs) {
      returnedSet.add(doc.value.id)
      if (index.upsertTask(doc.value)) {
        changedDocs.set(doc.value.id, doc)
        mutated = true
      }
    }
    for (const id of newlyClosedIds) {
      if (!returnedSet.has(id) && index.deleteTask(id)) {
        index.cachedRemote?.snapshot.removeDoc("tasks", id)
        mutated = true
      }
    }
  }

  if (remoteIds) {
    const remoteIdSet = new Set(remoteIds)
    for (const id of [...index.tasksById.keys()]) {
      if (!remoteIdSet.has(id) && !pendingIds.has(id) && index.deleteTask(id)) {
        index.cachedRemote?.snapshot.removeDoc("tasks", id)
        mutated = true
      }
    }
  }

  if (index.overlayPendingOutbox()) mutated = true
  persistChangedDocs(index.cachedRemote, changedDocs)
  if (mutated) index.touchMutation()
  return { reconciled: Boolean(remoteIds) }
}

/** Cold remote hydration when no local snapshot exists yet (tries full `_changes`, then status-indexed batches). */
export async function hydrateIndexFromRemote(
  index: TaskCacheIndex,
  changesFeedState: "unknown" | "yes" | "no",
): Promise<"unknown" | "yes" | "no"> {
  let nextFeedState = changesFeedState
  if (index.board.changesSince && nextFeedState !== "no") {
    try {
      const fullFeed = await index.board.changesSince("tasks", undefined)
      applyChangeFeedDelta(index, fullFeed)
      return "yes"
    } catch (err) {
      if (err instanceof UnknownOpError) nextFeedState = "no"
      else throw err
    }
  }
  const batches = await Promise.all(
    [...ACTIVE_STATUSES, ...TERMINAL_STATUSES].map((status) => index.board.listTasks({ statuses: [status] })),
  )
  const docs = new Map<string, StoredDoc<Task>>()
  for (const batch of batches) {
    for (const doc of batch) {
      index.upsertTask(doc.value)
      docs.set(doc.value.id, doc)
    }
  }
  index.overlayPendingOutbox()
  persistChangedDocs(index.cachedRemote, docs)
  index.touchMutation()
  return nextFeedState
}
