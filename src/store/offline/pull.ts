import type { MessageRecord } from "../../core/model.js"
import type { RemoteHttpStore } from "../remote.js"
import type { OfflineCache } from "./cache.js"
import type { SnapshotDoc } from "./snapshot.js"
import { isSameRecord } from "./records.js"

/** Inputs needed to refresh the shared offline snapshot and repository ledgers from the board. */
export interface PullContext {
  remote: RemoteHttpStore
  cache: OfflineCache
  now: () => Date
  releaseOffline: () => void
}

/** Refresh only the repository commit ledgers (used by replay-only syncs). */
export async function pullLedgers(
  ctx: PullContext,
  repoKeys: string[],
): Promise<{ db: string; count: number }[]> {
  const summary: { db: string; count: number }[] = []
  for (const repoKey of repoKeys) {
    const entries = await ctx.remote.listApprovedCommits(repoKey)
    ctx.cache.snapshot.writeLedger(repoKey, entries)
    summary.push({ db: `approvals:${repoKey}`, count: entries.length })
  }
  ctx.releaseOffline()
  return summary
}

/** Read the board across all databases and replace the shared snapshot with what it holds. */
export async function pullSnapshot(
  ctx: PullContext,
  repoKeys: string[],
): Promise<{ db: string; count: number }[]> {
  const pulledAt = ctx.now().toISOString()
  const summary: { db: string; count: number }[] = []

  const messages = await ctx.remote.listAllMessages({})
  const known = ctx.cache.snapshot.readDocs<MessageRecord>("requests")
  const docs = new Map<string, SnapshotDoc<MessageRecord>>()
  for (const record of messages) {
    const prev = known.get(record.id)
    const keepRev = prev?.rev !== undefined && isSameRecord(prev.value, record)
    docs.set(record.id, keepRev ? { value: record, rev: prev.rev } : { value: record })
  }
  await fillRevisions(ctx.remote, docs)
  ctx.cache.snapshot.replaceDocs("requests", docs, pulledAt)
  summary.push({ db: "requests", count: docs.size })

  const tasks = await ctx.remote.listTasks()
  ctx.cache.snapshot.replaceDocs(
    "tasks",
    new Map(tasks.map((doc) => [doc.value.id, doc] as const)),
    pulledAt,
  )
  summary.push({ db: "tasks", count: tasks.length })

  const incidents = await ctx.remote.listIncidents()
  ctx.cache.snapshot.replaceDocs(
    "incidents",
    new Map(incidents.map((doc) => [doc.value.id, doc] as const)),
    pulledAt,
  )
  summary.push({ db: "incidents", count: incidents.length })

  const memories = await ctx.remote.listMemories()
  ctx.cache.snapshot.replaceDocs(
    "memories",
    new Map(memories.map((doc) => [doc.value.id, doc] as const)),
    pulledAt,
  )
  summary.push({ db: "memories", count: memories.length })

  summary.push(...(await pullLedgers(ctx, repoKeys)))
  return summary
}

/**
 * Learn the revision of request documents missing one in the pulled snapshot.
 *
 * A listing of the board does not carry revisions, and the revision is what the next
 * guarded write rests on - so the pull fetches only the ones it does not already know.
 */
async function fillRevisions(
  remote: RemoteHttpStore,
  docs: Map<string, SnapshotDoc<MessageRecord>>,
): Promise<void> {
  const missing: string[] = []
  for (const [id, doc] of docs) {
    if (!doc.rev) missing.push(id)
  }
  const concurrency = 8
  for (let i = 0; i < missing.length; i += concurrency) {
    const batch = missing.slice(i, i + concurrency)
    const fetched = await Promise.all(
      batch.map(async (id) => {
        try {
          return await remote.getMessage(id)
        } catch {
          return undefined
        }
      }),
    )
    for (const doc of fetched) {
      if (doc) docs.set(doc.value.id, { value: doc.value, ...(doc.rev ? { rev: doc.rev } : {}) })
    }
  }
}
