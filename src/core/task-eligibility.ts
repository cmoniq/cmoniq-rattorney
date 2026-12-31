import { roomPlanIncludesNow } from "./room-plan.js"
import { conflictClaimRefusal, ongoingConflictsOf } from "./task-conflicts.js"
import { handoffClaimBlocker } from "./task-handoff.js"
import {
  isClaimActive,
  isReservationActive,
  isTerminalStatus,
  type Task,
  type TaskReservation,
  type TaskStatus,
} from "./work-model.js"

/** Legacy terminal status strings still present in older stores prior to status migration. */
const LEGACY_CLOSED_STATUSES: ReadonlySet<string> = new Set(["closed", "wont-do"])

/** Structured reason a task is ineligible for readiness or claim by a caller session. */
export type TaskEligibilityBlocker =
  | "closed"
  | "vetoed"
  | "backlog"
  | "blocked"
  | "predecessors"
  | "handoff"
  | "claimed-by-other"
  | "claimed-by-self"
  | "reserved-by-other"
  | "conflicting-task"
  | "awaits-close"
  | "quota-window"

/** Options governing canonical session-aware task eligibility evaluation. */
export interface TaskEligibilityOptions {
  /** Caller session id when known; omitted/undefined represents an anonymous/unscoped caller. */
  readonly sessionId?: string
  /** Claim override: allow claiming despite unresolved `blockedBy` predecessors. */
  readonly ignoreDependencies?: boolean
  /** Claim override: allow claiming despite a future or human-targeted structured handoff. */
  readonly ignoreHandoff?: boolean
  /** Readiness override: include batch tasks outside the current quotapus 5-hour window. */
  readonly ignoreRoomPlan?: boolean
  /** Claim override: allow claiming beside an `ongoing` conflicting task after user agreement. */
  readonly parallel?: boolean
}

/** Claim refusal produced by the canonical eligibility rule when `canClaim` is false. */
export interface TaskEligibilityClaimRefusal {
  readonly reason: "closed" | "vetoed" | "blocked" | "leased"
  readonly detail: string
  readonly blocker: TaskEligibilityBlocker
}

/**
 * Canonical session-aware eligibility answer for one task at a point in time.
 *
 * Shared by ready-task listings (`task-ready.ts`), task classification (`task-classification.ts`),
 * task opening (`task-reservation.ts`), and task claiming (`task-lease.ts`, which re-evaluates
 * against live store facts before writing).
 */
export interface TaskEligibility {
  /** Whether the task should appear in a ready-task listing for this caller. */
  readonly isReady: boolean
  /** Whether this caller may claim (or renew its own live claim on) this task. */
  readonly canClaim: boolean
  /** Whether claiming by this caller renews an existing live claim held by the same session. */
  readonly isRenewal: boolean
  /** Whether the task holds an active reservation belonging to this caller session. */
  readonly reservedBySelf: boolean
  /** Whether the task holds an active reservation belonging to another session (or any session if anonymous). */
  readonly reservedByOther: boolean
  /** Whether the task holds an unexpired claim lease (for any session). */
  readonly claimActive: boolean
  /** Ongoing conflicting tasks discovered in the supplied dependency map. */
  readonly ongoingConflicts: readonly Task[]
  /** Claim refusal reason and message when `canClaim` is false. */
  readonly claimRefusal?: TaskEligibilityClaimRefusal
  /** Primary blocker explaining why `isReady` is false, when `!isReady`. */
  readonly readyBlocker?: TaskEligibilityBlocker
}

/** Whether a reservation is active and held by the given caller session. */
export function isReservedBySelf(
  reservation: TaskReservation | undefined,
  sessionId: string | undefined,
  nowMs: number,
): boolean {
  return Boolean(sessionId && isReservationActive(reservation, nowMs) && reservation.sessionId === sessionId)
}

/** Whether a reservation is active and excludes the given caller session (or anonymous caller). */
export function isReservedByOther(
  reservation: TaskReservation | undefined,
  sessionId: string | undefined,
  nowMs: number,
): boolean {
  return isReservationActive(reservation, nowMs) && reservation.sessionId !== sessionId
}

/**
 * Whether a landed task only waits for its close: the delivery stands at `close` and every
 * check is `passed` or `skipped` (`SRQ-RAT-010`).
 *
 * A batch task does not count: its runner finds the landed task in the ready list and closes it.
 */
export function awaitsOnlyItsClose(task: Task): boolean {
  if (task.batch || task.delivery?.next !== "close" || task.verification.length === 0) return false
  return task.verification.every((item) => item.status === "passed" || item.status === "skipped")
}

function isClosedStatus(status: TaskStatus): boolean {
  return isTerminalStatus(status) || LEGACY_CLOSED_STATUSES.has(status)
}

/**
 * Evaluate canonical session-aware task eligibility for preview (`list`, `ready`, `show`) and `claim`.
 *
 * One rule decides both readiness and claimability so a session holding a 5-minute reservation sees
 * its own reserved task as ready and claimable while rival or anonymous callers see it excluded and
 * refused. Claim callers still fetch live store records before invoking this rule and committing.
 */
export function evaluateTaskEligibility(
  task: Task,
  dependencies: ReadonlyMap<string, Task>,
  nowMs: number = Date.now(),
  options: TaskEligibilityOptions = {},
): TaskEligibility {
  const callerSession = options.sessionId?.trim() || undefined
  const claimActive = isClaimActive(task.claim, nowMs)
  const reservedBySelf = isReservedBySelf(task.reservation, callerSession, nowMs)
  const reservedByOther = isReservedByOther(task.reservation, callerSession, nowMs)

  const refuse = (
    reason: TaskEligibilityClaimRefusal["reason"],
    blocker: TaskEligibilityBlocker,
    detail: string,
    ongoingConflicts: readonly Task[] = [],
  ): TaskEligibility => ({
    isReady: false,
    canClaim: false,
    isRenewal: false,
    reservedBySelf,
    reservedByOther,
    claimActive,
    ongoingConflicts,
    claimRefusal: { reason, blocker, detail },
    readyBlocker: blocker,
  })

  if (isClosedStatus(task.status)) {
    return refuse("closed", "closed", `Task ${task.id} is ${task.status} and cannot be claimed.`)
  }

  if (task.veto) {
    const reasonSuffix = task.veto.reason ? ` (${task.veto.reason})` : ""
    return refuse("vetoed", "vetoed", `Task ${task.id} carries a recorded veto${reasonSuffix} and cannot be claimed.`)
  }

  if (task.status === "backlog") {
    return refuse("blocked", "backlog", `Task ${task.id} is in backlog and cannot be claimed - move it to open first.`)
  }

  if (task.status === "blocked") {
    return refuse("blocked", "blocked", `Task ${task.id} is blocked and cannot be claimed - move it to open first.`)
  }

  if (!options.ignoreDependencies) {
    const blockers = task.blockedBy.filter((id) => dependencies.get(id)?.status !== "resolved")
    if (blockers.length > 0) {
      return refuse("blocked", "predecessors", `Task ${task.id} waits for ${blockers.join(", ")}.`)
    }
  }

  if (!options.ignoreHandoff) {
    const handoffBlocker = handoffClaimBlocker(task.id, task.handoff, nowMs)
    if (handoffBlocker) {
      return refuse("blocked", "handoff", handoffBlocker)
    }
  }

  const existing = task.claim
  if (existing && claimActive && existing.sessionId !== callerSession) {
    return refuse(
      "leased",
      "claimed-by-other",
      `Task ${task.id} is claimed by session ${existing.sessionId} until ${existing.leaseExpiresAt}.`,
    )
  }

  if (reservedByOther && task.reservation) {
    return refuse(
      "leased",
      "reserved-by-other",
      `Task ${task.id} is reserved for session ${task.reservation.sessionId} until ${task.reservation.expiresAt}.`,
    )
  }

  const parallel = options.parallel === true
  const ongoingConflicts =
    task.status === "open" || parallel ? ongoingConflictsOf(task, dependencies.values()) : []
  if (ongoingConflicts.length > 0 && !parallel) {
    return refuse("blocked", "conflicting-task", conflictClaimRefusal(task, ongoingConflicts), ongoingConflicts)
  }

  const isRenewal = existing !== undefined && claimActive && existing.sessionId === callerSession

  // Ready-list-only gates: active self-claims, landed close-only tasks, and future batch windows
  // remain claimable/renewable explicitly, but are not offered as fresh ready work.
  let readyBlocker: TaskEligibilityBlocker | undefined
  if (claimActive) {
    readyBlocker = "claimed-by-self"
  } else if (awaitsOnlyItsClose(task)) {
    readyBlocker = "awaits-close"
  } else if (task.batch && !options.ignoreRoomPlan && !roomPlanIncludesNow(task.batch.roomPlan, nowMs)) {
    readyBlocker = "quota-window"
  }

  return {
    isReady: readyBlocker === undefined,
    canClaim: true,
    isRenewal,
    reservedBySelf,
    reservedByOther,
    claimActive,
    ongoingConflicts,
    ...(readyBlocker ? { readyBlocker } : {}),
  }
}
