import type { Store } from "../store/types.js"
import {
  observeExpiredReservation,
  observeReadyListReservationOmissions,
  type ReservationTelemetryOrigin,
} from "./reservation-telemetry.js"
import { listOngoingTasks } from "./task-conflicts.js"
import { evaluateTaskEligibility } from "./task-eligibility.js"
import { matchesTagsFilter } from "./tags.js"
import { matchesTaskHandoffFilter } from "./task-handoff.js"
import type { Task, TaskStatus } from "./work-model.js"
import { nowMs as clockMs } from "./work-clock.js"

/**
 * The tasks that can be worked on right now.
 *
 * A task is ready when it is `open` (or `ongoing` with a lease that ran out), holds no
 * active lease and no reservation belonging to another session, is not held by a future or
 * human-targeted structured handoff, every predecessor of its `blockedBy` list is `resolved`,
 * and no conflicting task is `ongoing`.
 */
export async function listReadyTaskRecords(
  store: Store,
  filter?: {
    project?: string
    chain?: string
    excludeChains?: readonly string[]
    tags?: readonly string[]
    host?: string
    sessionId?: string
    origin?: ReservationTelemetryOrigin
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
      ...(filter?.excludeChains?.length ? { excludeChains: filter.excludeChains } : {}),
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
  if (filter?.project || filter?.chain || filter?.excludeChains?.length || filter?.tags?.length) {
    // The filter leaves out the conflicting tasks of other projects, chains and tags.
    for (const ongoing of await listOngoingTasks(store)) byId.set(ongoing.id, byId.get(ongoing.id) ?? ongoing)
  }

  const ignoreRoomPlan = filter?.ignoreRoomPlan === true
  const sessionId = filter?.sessionId?.trim() || undefined
  const ready: Task[] = []
  const omittedForReservation: Task[] = []

  for (const task of candidates) {
    if (filter?.project && task.project !== filter.project) continue
    if (filter?.chain && task.chain !== filter.chain) continue
    if (!matchesTagsFilter(task.tags, filter?.tags)) continue
    if (!matchesTaskHandoffFilter(task, { host: filter?.host, readyMode: true })) continue

    observeExpiredReservation({ task, nowMs, operation: "list_ready_tasks", origin: filter?.origin })
    const eligibility = evaluateTaskEligibility(task, byId, nowMs, { sessionId, ignoreRoomPlan })
    if (eligibility.isReady) {
      ready.push(task)
    } else if (eligibility.readyBlocker === "reserved-by-other" && task.reservation) {
      // Count omission only when the rival reservation is the sole reason the task was excluded.
      const wouldBeReady = evaluateTaskEligibility(task, byId, nowMs, {
        sessionId: task.reservation.sessionId,
        ignoreRoomPlan,
      }).isReady
      if (wouldBeReady) omittedForReservation.push(task)
    }
  }

  ready.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))

  observeReadyListReservationOmissions({
    omitted: omittedForReservation,
    returnedCount: ready.length,
    callerSessionId: sessionId,
    nowMs,
    origin: filter?.origin,
  })

  return ready
}

/**
 * Whether a task is ready now for the given caller session: delegates to the canonical
 * session-aware eligibility rule (`evaluateTaskEligibility`).
 */
export function isTaskReady(
  task: Task,
  dependencies: ReadonlyMap<string, Task>,
  nowMs: number = Date.now(),
  options: { readonly ignoreRoomPlan?: boolean; readonly sessionId?: string } = {},
): boolean {
  return evaluateTaskEligibility(task, dependencies, nowMs, options).isReady
}
