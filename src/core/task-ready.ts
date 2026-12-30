import type { Store } from "../store/types.js"
import { matchesTagsFilter } from "./tags.js"
import { matchesTaskHandoffFilter } from "./task-handoff.js"
import { isTaskReady, type Task, type TaskStatus } from "./work-model.js"
import { nowMs as clockMs } from "./work-clock.js"

/**
 * The tasks that can be worked on right now.
 *
 * A task is ready when it is `open` (or `ongoing` with a lease that ran out), holds no
 * active lease, is not held by a future or human-targeted structured handoff, and every
 * predecessor of its `blockedBy` list is `resolved`.
 */
export async function listReadyTaskRecords(
  store: Store,
  filter?: {
    project?: string
    chain?: string
    tags?: readonly string[]
    host?: string
    now?: Date
    ignoreRoomPlan?: boolean
  },
): Promise<Task[]> {
  const nowMs = clockMs(filter?.now)
  const activeStatuses: readonly TaskStatus[] = ["open", "ongoing"]
  const fetched = (
    await store.listTasks({
      statuses: activeStatuses,
      ...(filter?.project ? { project: filter.project } : {}),
      ...(filter?.chain ? { chain: filter.chain } : {}),
      ...(filter?.tags?.length ? { tags: filter.tags } : {}),
    })
  ).map((doc) => doc.value)
  const byId = new Map(fetched.map((doc) => [doc.id, doc]))
  const candidates = fetched.filter((task) => activeStatuses.includes(task.status))
  if (candidates.length === fetched.length) {
    const missing = Array.from(new Set(candidates.flatMap((t) => t.blockedBy).filter((id) => !byId.has(id))))
    if (missing.length > 0) {
      for (const dep of await store.listTasks({ ids: missing })) byId.set(dep.value.id, dep.value)
    }
  }
  return candidates
    .filter((task) => {
      if (filter?.project && task.project !== filter.project) return false
      if (filter?.chain && task.chain !== filter.chain) return false
      if (!matchesTagsFilter(task.tags, filter?.tags)) return false
      if (!matchesTaskHandoffFilter(task, { host: filter?.host, readyMode: true })) return false
      return isTaskReady(task, byId, nowMs, { ignoreRoomPlan: filter?.ignoreRoomPlan === true })
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
}
