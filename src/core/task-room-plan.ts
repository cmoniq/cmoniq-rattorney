import type { Store } from "../store/types.js"
import { reportWrittenRecord } from "../logging/outcome-line.js"
import type { RoomPlan } from "./room-plan.js"
import { versionsAfter } from "./task-history.js"
import { applyRoomPlan } from "./work-batch.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import type { Task } from "./work-model.js"
import { checkFence, type WorkOutcome, type WriteOptions } from "./work-outcome.js"
import { writeTask } from "./work-store.js"

/**
 * Room-plan writes for batch tasks.
 *
 * The plan says in which 5-hour windows a batch task runs. Only quotapus knows that,
 * so the plan is written through its own path rather than task field patches.
 */

export async function setTaskRoomPlan(
  store: Store,
  taskId: string,
  plan: RoomPlan,
  opts?: WriteOptions,
): Promise<WorkOutcome<Task>> {
  const stored = await store.getTask(taskId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${taskId} does not exist.` }
  }
  const task = stored.value
  const nowMs = clockMs(opts?.now)
  const fence = checkFence(task, opts, nowMs)
  if (fence) return { ok: false, reason: "fenced", detail: fence }
  if (!task.batch) {
    // A task that is not batch work has no room: a plan for it would name windows of a
    // subscription it never uses.
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task ${task.id} is not a batch task: it has no room plan.`,
    }
  }
  const next: Task = {
    ...task,
    batch: applyRoomPlan(task.batch, plan),
    updatedAt: nowIso(opts?.now),
  }
  return await writeTask(store, next, stored.rev, { before: task, sessionId: opts?.sessionId })
}

/** One entry of a batched room-plan update. */
export interface RoomPlanBatchEntry {
  readonly id: string
  readonly plan: RoomPlan
}

/** One failed entry of a batched room-plan update. */
export interface RoomPlanBatchFailure {
  readonly id: string
  readonly reason: string
  readonly detail: string
}

/** Outcome of writing room plans for multiple tasks in one batched call. */
export interface RoomPlanBatchResult {
  readonly written: Task[]
  readonly failed: RoomPlanBatchFailure[]
}

/**
 * Write room plans for a batch of tasks with one bulk task fetch and, when the store supports
 * atomic batch writes (such as local SQLite), one write transaction.
 */
export async function setTaskRoomPlans(
  store: Store,
  entries: readonly RoomPlanBatchEntry[],
  opts?: WriteOptions,
): Promise<RoomPlanBatchResult> {
  if (entries.length === 0) return { written: [], failed: [] }
  const uniqueIds = Array.from(new Set(entries.map((entry) => entry.id)))
  const storedDocs = await store.listTasks({ ids: uniqueIds })
  const byId = new Map(storedDocs.map((doc) => [doc.value.id, doc]))
  const nowMs = clockMs(opts?.now)
  const updatedAt = nowIso(opts?.now)

  const candidates: Array<{
    readonly before: Task
    readonly next: Task
    readonly expectedRev: string | undefined
  }> = []
  const failed: RoomPlanBatchFailure[] = []

  for (const entry of entries) {
    const stored = byId.get(entry.id)
    if (!stored) {
      failed.push({ id: entry.id, reason: "not-found", detail: `Task ${entry.id} does not exist.` })
      continue
    }
    const task = stored.value
    const fence = checkFence(task, opts, nowMs)
    if (fence) {
      failed.push({ id: entry.id, reason: "fenced", detail: fence })
      continue
    }
    if (!task.batch) {
      failed.push({
        id: entry.id,
        reason: "invalid-target",
        detail: `Task ${task.id} is not a batch task: it has no room plan.`,
      })
      continue
    }
    const next: Task = {
      ...task,
      batch: applyRoomPlan(task.batch, entry.plan),
      updatedAt,
    }
    candidates.push({ before: task, next, expectedRev: stored.rev })
  }

  const written: Task[] = []
  if (candidates.length === 0) return { written, failed }

  if (store.putTasksIfMatch) {
    const prepared = candidates.map(({ before, next, expectedRev }) => ({
      task: { ...next, versions: versionsAfter(before, next, opts?.sessionId) },
      expectedRev,
    }))
    const outcomes = await store.putTasksIfMatch(prepared)
    for (let i = 0; i < outcomes.length; i += 1) {
      const outcome = outcomes[i]!
      const task = prepared[i]!.task
      if (outcome.ok) {
        reportWrittenRecord(task.id)
        written.push(task)
      } else {
        failed.push({
          id: outcome.id,
          reason: outcome.conflict ? "conflict" : "error",
          detail: outcome.detail ?? `Another writer changed task ${task.id} first.`,
        })
      }
    }
    return { written, failed }
  }

  for (const { before, next, expectedRev } of candidates) {
    const outcome = await writeTask(store, next, expectedRev, { before, sessionId: opts?.sessionId })
    if (outcome.ok && outcome.value) {
      written.push(outcome.value)
    } else {
      failed.push({
        id: next.id,
        reason: outcome.reason ?? "error",
        detail: outcome.detail ?? `Could not write room plan for task ${next.id}.`,
      })
    }
  }
  return { written, failed }
}
