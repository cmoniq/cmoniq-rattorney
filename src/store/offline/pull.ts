import type { RemoteHttpStore } from "../remote.js"
import type { OfflineCache } from "./cache.js"

/** Inputs needed to refresh the shared work-item offline snapshot from the board. */
export interface PullContext {
  remote: RemoteHttpStore
  cache: OfflineCache
  now: () => Date
  releaseOffline: () => void
}

/** Read shared work items (`tasks`, `incidents`, `memories`) from the board and replace the snapshot. */
export async function pullSnapshot(
  ctx: PullContext,
): Promise<{ db: string; count: number }[]> {
  const pulledAt = ctx.now().toISOString()
  const summary: { db: string; count: number }[] = []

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

  ctx.releaseOffline()
  return summary
}
