import { UnknownOpError, type ChangeFeed } from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import type { OfflineCache } from "./cache.js"
import type { DocumentDb, SnapshotChanges, SnapshotDoc } from "./snapshot.js"

/** Inputs needed to refresh the shared work-item offline snapshot from the remote server. */
export interface PullContext {
  remote: RemoteHttpStore
  cache: OfflineCache
  now: () => Date
  releaseOffline: () => void
}

/** The work-item databases the snapshot holds, in the order the pull takes them. */
const SNAPSHOT_DBS: readonly DocumentDb[] = ["tasks", "incidents", "memories", "workers"]

/** The kind of document each database holds - the feed may carry foreign documents. */
const DOC_TYPES: Record<DocumentDb, string> = {
  tasks: "task",
  incidents: "incident",
  memories: "memory",
  workers: "worker-status",
}

/**
 * Read shared work items (`tasks`, `incidents`, `memories`) from the remote server and refresh the
 * snapshot.
 *
 * The pull is incremental where the remote server can be: the snapshot holds the cursor of every
 * database, and the remote server answers with the changes since that cursor - the changed
 * documents with their revisions, the tombstones of the deleted ones. A board that does not
 * know the feed (a service of an older release) answers 404, and the pull takes the full
 * listing instead, exactly as it did before the feed existed.
 */
export async function pullSnapshot(
  ctx: PullContext,
): Promise<{ db: string; count: number }[]> {
  const pulledAt = ctx.now().toISOString()
  const summary: { db: string; count: number }[] = []

  for (const db of SNAPSHOT_DBS) {
    const cursor = ctx.cache.snapshot.cursor(db)
    const feed = await pullChanges(ctx, db, cursor)
    const changes = feed ? toChanges(db, feed) : undefined
    if (feed && changes) {
      ctx.cache.snapshot.applyChanges(db, changes, pulledAt)
      summary.push({ db, count: feed.results.length })
      continue
    }
    // The feed carried something the snapshot cannot apply, or the remote server does not know the
    // feed at all: the full listing is the answer that cannot be wrong.
    const docs = await pullFull(ctx, db)
    ctx.cache.snapshot.replaceDocs(db, docs, pulledAt)
    summary.push({ db, count: docs.size })
  }

  ctx.releaseOffline()
  return summary
}

/**
 * The changes of one database since the cursor the snapshot holds.
 *
 * `undefined` asks for the whole feed - the full pull, in the terms of the feed. A service
 * of the older release does not know the operation and answers 404; the caller reads that
 * as `UnknownOpError` and falls back to the full listing.
 */
async function pullChanges(
  ctx: PullContext,
  db: DocumentDb,
  cursor: string | undefined,
): Promise<ChangeFeed | undefined> {
  try {
    return await ctx.remote.changesSince(db, cursor)
  } catch (err) {
    if (err instanceof UnknownOpError) return undefined
    // An older remote service rejects `"workers"` on `changesSince` with 400 invalid_request;
    // fall back to `pullFull` (which gracefully degrades to an empty worker list).
    if (db === "workers" && err instanceof Error && /refused the call \(changesSince\)/i.test(err.message)) {
      return undefined
    }
    throw err
  }
}

/**
 * The changes of the feed in the terms of the snapshot.
 *
 * The feed may carry documents of another kind - a database can hold more than one type -
 * and the snapshot holds one kind per database, so the foreign documents are left alone.
 * A tombstone is a deletion: the document is gone from the remote server, and the snapshot drops it.
 *
 * `undefined` is the answer when the feed carries a change the snapshot cannot apply - a
 * change without a document, or a document that does not match its id. The caller then
 * takes the full listing, which cannot be wrong; a change that is skipped would leave the
 * snapshot stale for ever.
 */
function toChanges(db: DocumentDb, feed: ChangeFeed): SnapshotChanges<unknown> | undefined {
  const upserts = new Map<string, SnapshotDoc<unknown>>()
  const deleted: string[] = []
  for (const change of feed.results) {
    if (change.deleted) {
      deleted.push(change.id)
      continue
    }
    const doc = change.doc as { id?: string; type?: string } | undefined
    if (!doc || typeof doc !== "object") return undefined
    if (doc.type !== DOC_TYPES[db]) continue
    if (doc.id !== undefined && doc.id !== change.id) return undefined
    upserts.set(change.id, {
      value: change.doc,
      ...(change.rev ? { rev: change.rev } : {}),
    })
  }
  return { upserts, deleted, cursor: feed.cursor }
}

/** The full listing of one database - the pull of a board that does not know the feed. */
async function pullFull(
  ctx: PullContext,
  db: DocumentDb,
): Promise<Map<string, SnapshotDoc<unknown>>> {
  if (db === "tasks") {
    const tasks = await ctx.remote.listTasks()
    return new Map<string, SnapshotDoc<unknown>>(
      tasks.map((doc) => [doc.value.id, doc] as const),
    )
  }
  if (db === "incidents") {
    const incidents = await ctx.remote.listIncidents()
    return new Map<string, SnapshotDoc<unknown>>(
      incidents.map((doc) => [doc.value.id, doc] as const),
    )
  }
  if (db === "memories") {
    const memories = await ctx.remote.listMemories()
    return new Map<string, SnapshotDoc<unknown>>(
      memories.map((doc) => [doc.value.id, doc] as const),
    )
  }
  const workers = await ctx.remote.listWorkerStatuses()
  return new Map<string, SnapshotDoc<unknown>>(
    workers.map((doc) => [doc.value.id, doc] as const),
  )
}
