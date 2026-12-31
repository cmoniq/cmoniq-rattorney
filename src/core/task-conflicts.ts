import { ConflictError, StoreUnavailableError, type Store } from "../store/types.js"
import { cloneTaskHandoff } from "./task-handoff.js"
import type { Task, TaskClaim } from "./work-model.js"
import type { WorkOutcome } from "./work-outcome.js"

/** Who merges when two conflicting tasks are worked on at the same time. */
const PARALLEL_MERGE_RULE =
  "The session that lands second merges. When a worker ends one of the two tasks with a pull request, the session of the other task merges."

/** Maximum guarded-write attempts when rolling back a claim that raced a conflicting task. */
const MAX_CONFLICT_ROLLBACK_ATTEMPTS = 2

/**
 * Two tasks conflict when at least one of them names the other in `conflictsWith`. Usually both do, but
 * one entry is enough. The relation has no order: either task may come first, only not both at once.
 */
export function areConflictingTasks(task: Task, other: Task): boolean {
  if (task.id === other.id) return false
  return Boolean(task.conflictsWith?.includes(other.id) || other.conflictsWith?.includes(task.id))
}

/** The conflicting tasks of `task` among `candidates` that are being worked on. */
export function ongoingConflictsOf(task: Task, candidates: Iterable<Task>): Task[] {
  const conflicts: Task[] = []
  for (const candidate of candidates) {
    if (candidate.status === "ongoing" && areConflictingTasks(task, candidate)) conflicts.push(candidate)
  }
  return conflicts
}

/**
 * Ongoing conflicts of `task` that were not explicitly approved in `task.claim.parallelWith`.
 *
 * Used during offline outbox replay so a task claimed offline with `parallel: true` beside a
 * known ongoing task can replay, while any newly started conflicting task on the remote board
 * parks the replay instead of creating an unapproved dual claim.
 */
export function unapprovedOngoingConflicts(task: Task, candidates: Iterable<Task>): Task[] {
  const approved = new Set(task.claim?.parallelWith ?? [])
  return ongoingConflictsOf(task, candidates).filter((other) => !approved.has(other.id))
}

/**
 * Roll back an `open -> ongoing` claim write after a post-write conflict check discovered a
 * racing conflicting task (`SRQ-RAT-224`).
 *
 * Fences strictly on `(writtenClaim.sessionId, writtenClaim.attempt)` so a concurrent takeover
 * or operator override is never clobbered. Restores pre-claim `handoff`, `reservation`,
 * `taskFocus`, `batch`, and `versions` (preventing lost metadata and phantom history entries on
 * a refused claim) while keeping `claim.attempt` incremented with an expired lease so the
 * fencing token never regresses.
 */
export async function rollbackConflictingTaskClaim(
  store: Store,
  originalTask: Task,
  writtenClaim: TaskClaim,
  stamp: string,
): Promise<void> {
  for (let retry = 0; retry < MAX_CONFLICT_ROLLBACK_ATTEMPTS; retry += 1) {
    const latest = await store.getTask(originalTask.id)
    if (!latest) return
    const current = latest.value
    if (
      current.status !== "ongoing" ||
      current.claim?.sessionId !== writtenClaim.sessionId ||
      current.claim?.attempt !== writtenClaim.attempt
    ) {
      return
    }
    const restored: Task = {
      ...current,
      status: originalTask.status,
      claim: { ...current.claim, leaseExpiresAt: stamp },
      updatedAt: stamp,
    }
    if (originalTask.handoff) restored.handoff = cloneTaskHandoff(originalTask.handoff)
    else delete restored.handoff
    if (originalTask.reservation) restored.reservation = { ...originalTask.reservation }
    else delete restored.reservation
    if (originalTask.taskFocus) restored.taskFocus = originalTask.taskFocus.map((step) => ({ ...step }))
    else delete restored.taskFocus
    if (originalTask.batch) restored.batch = { ...originalTask.batch }
    else delete restored.batch
    if (originalTask.versions) restored.versions = [...originalTask.versions]
    else delete restored.versions

    try {
      await store.putTaskIfMatch(restored, latest.rev)
      return
    } catch (err) {
      if (err instanceof ConflictError) continue
      throw err
    }
  }
}

/**
 * Verify post-write exclusivity for an `open -> ongoing` claim without `parallel: true` (`SRQ-RAT-224`).
 *
 * Re-reads ongoing tasks after the claim write lands: if the store dropped from online into an
 * offline cache mid-claim, throws `StoreUnavailableError` rather than trusting a stale snapshot;
 * if a conflicting ongoing task appeared concurrently, rolls back the claim and returns a refusal.
 */
export async function verifyPostWriteTaskConflicts(
  store: Store,
  originalTask: Task,
  writtenTask: Task,
  writtenClaim: TaskClaim,
  wasDegradedBeforeWrite: boolean,
  stamp: string,
): Promise<WorkOutcome<Task> | undefined> {
  const postOngoing = await listOngoingTasks(store)
  if (!wasDegradedBeforeWrite && store.degraded === true) {
    throw new StoreUnavailableError(
      `ERROR: claim of task ${originalTask.id} could not be verified online because the remote store became unreachable before post-write conflict verification. Run \`rattorney task show ${originalTask.id}\` once the store is reachable and release or retry the claim.`,
      undefined,
      { operation: "claim_task:post-write-conflict-check", reason: "store degraded mid-claim" },
    )
  }
  const postConflicts = ongoingConflictsOf(writtenTask, postOngoing)
  if (postConflicts.length === 0) return undefined
  await rollbackConflictingTaskClaim(store, originalTask, writtenClaim, stamp)
  return { ok: false, reason: "blocked", detail: conflictClaimRefusal(originalTask, postConflicts) }
}

/**
 * Every task that is being worked on. One entry of either task makes a conflict, so a lookup by the ids
 * that one task names could miss it.
 */
export async function listOngoingTasks(store: Store): Promise<Task[]> {
  return (await store.listTasks({ statuses: ["ongoing"] })).map((doc) => doc.value)
}

/** The tasks of a session, each with a conflicting task that another session claimed with `parallel: true`. */
export async function listParallelClaims(store: Store, sessionId: string): Promise<Array<{ own: Task; other: Task }>> {
  const ongoing = await listOngoingTasks(store)
  const isOwn = (task: Task) => task.claim?.sessionId === sessionId
  return ongoing.filter(isOwn).flatMap((own) =>
    ongoing
      .filter((other) => !isOwn(other) && other.claim?.parallelWith?.includes(own.id))
      .map((other) => ({ own, other })),
  )
}

function workerOf(task: Task): string {
  return task.claim ? `session ${task.claim.sessionId}` : "an unknown session"
}

/** The refusal of a claim while a conflicting task is being worked on. */
export function conflictClaimRefusal(task: Task, conflicts: readonly Task[]): string {
  const ongoing = conflicts.map((other) => `${other.id} (${workerOf(other)})`).join(", ")
  return `Task ${task.id} conflicts with a task that is being worked on: ${ongoing}. Wait until that work is done. Only after the user has agreed to parallel work, claim with parallel: true (CLI: --parallel).`
}

/** The notice for the session that claims `task` beside conflicting tasks that are being worked on. */
export function parallelClaimNotice(task: Task, conflicts: readonly Task[]): string {
  const ongoing = conflicts.map((other) => `${workerOf(other)} works on task ${other.id}`).join(", ")
  return `Parallel work on conflicting tasks: ${ongoing}, which conflicts with your task ${task.id}. ${PARALLEL_MERGE_RULE}`
}

/** The notice for the session of `own` after another session has claimed the conflicting task `other`. */
export function parallelStartedNotice(own: Task, other: Task): string {
  return `Parallel work on conflicting tasks: ${workerOf(other)} has claimed task ${other.id}, which conflicts with your task ${own.id}. ${PARALLEL_MERGE_RULE}`
}
