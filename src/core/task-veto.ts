import type { Store } from "../store/types.js"
import { nowIso } from "./work-clock.js"
import { type Task, type TaskVeto } from "./work-model.js"
import type { WorkOutcome } from "./work-outcome.js"
import { writeTask } from "./work-store.js"

/**
 * Task veto lifecycle (`SRQ-RAT-201`, `SRQ-RAT-207`).
 *
 * Recording a veto marks a waiting (`backlog`, `open`, `blocked`), `ongoing` (even while
 * another session holds an active claim), or `resolved` task as permanently excluded from
 * autonomous start, batch marking, and landing until cleared by a full-access developer.
 */

const VETOABLE_STATUSES = new Set(["backlog", "open", "blocked", "ongoing", "resolved"])

export interface RecordVetoParams {
  readonly taskId: string
  readonly reason?: string
  readonly by?: string
  readonly sessionId?: string
  readonly now?: Date
}

export interface ClearVetoParams {
  readonly taskId: string
  readonly sessionId?: string
  readonly now?: Date
}

/** Record an explicit developer veto on a waiting, ongoing, or resolved task without claim fencing. */
export async function recordTaskVeto(
  store: Store,
  params: RecordVetoParams,
): Promise<WorkOutcome<Task>> {
  const stored = await store.getTask(params.taskId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
  }
  const task = stored.value
  if (!VETOABLE_STATUSES.has(task.status)) {
    return {
      ok: false,
      reason: "closed",
      detail: `Task ${task.id} is ${task.status} and cannot receive a veto.`,
    }
  }
  const stamp = nowIso(params.now)
  const trimmedReason = typeof params.reason === "string" ? params.reason.trim() : ""
  const trimmedBy = typeof params.by === "string" ? params.by.trim() : ""
  const existing = task.veto
  const veto: TaskVeto = existing
    ? {
        at: existing.at,
        ...(trimmedReason ? { reason: trimmedReason } : existing.reason ? { reason: existing.reason } : {}),
        ...(trimmedBy ? { by: trimmedBy } : existing.by ? { by: existing.by } : {}),
      }
    : {
        at: stamp,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        ...(trimmedBy ? { by: trimmedBy } : {}),
      }

  const next: Task = {
    ...task,
    veto,
    updatedAt: stamp,
  }
  return await writeTask(store, next, stored.rev, { before: task, sessionId: params.sessionId })
}

/** Clear an existing veto on a task (full-access developer action only; never exposed to narrow tokens). */
export async function clearTaskVeto(
  store: Store,
  params: ClearVetoParams,
): Promise<WorkOutcome<Task>> {
  const stored = await store.getTask(params.taskId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
  }
  const task = stored.value
  if (!task.veto) {
    return { ok: true, value: task }
  }
  const next: Task = { ...task, updatedAt: nowIso(params.now) }
  delete next.veto
  return await writeTask(store, next, stored.rev, { before: task, sessionId: params.sessionId })
}
