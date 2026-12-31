import { isClaimActive, type Task, type VerificationStatus } from "./work-model.js"
import type { InputViolation } from "./input-patterns.js"
import type { OpenRemediationTaskWarning } from "./incident-open-tasks.js"
import type { MissingStepCapabilities } from "./task-focus.js"
import type { ConcludedStaleTaskRequest, OpenLinkedTaskRequest } from "./stale-task-requests.js"

/**
 * The outcome of a write of the work engine and the guard that fences it.
 *
 * Every write of a task is guarded twice: by the lease (a writer must hold the claim,
 * with the attempt token that fences a zombie write) and by the revision of the stored
 * document. The types live here so that the engine, the checklist and the writes of the
 * store share one vocabulary.
 */

/** Why an operation on a task or an incident was refused. */
export type WorkRefusal =
  | "not-found"
  | "closed"
  | "blocked"
  | "vetoed"
  | "leased"
  | "fenced"
  | "expired"
  | "conflict"
  | "verification-incomplete"
  | "focus-incomplete"
  | "missing-capabilities"
  | "unvalidated-request"
  | "unlanded"
  | "invalid-target"

/** The outcome of every write the engine performs. */
export interface WorkOutcome<T> {
  /** True when the change landed. */
  ok: boolean
  /** The stored document after the operation. */
  value?: T
  /** The machine-readable reason of a refusal. */
  reason?: WorkRefusal
  /** Human-readable detail of a refusal. */
  detail?: string
  /** True when another writer won the race - the stored revision had moved on. */
  conflict?: boolean
  /** The verification items that block a close (1-based `index`). */
  blocking?: Array<{ index: number; check: string; status: VerificationStatus }>
  /** The values that broke a rule of the input specification. */
  violations?: InputViolation[]
  /** Non-blocking warning surfaced alongside a successful write (e.g. open remediation tasks or locally absent step capabilities). */
  warning?: string
  /** Set by a claim beside a conflicting task that is being worked on: the other task and who merges. */
  parallelNotice?: string
  /** Unfinished remediation tasks still linked to a resolved incident. */
  openRemediationTasks?: readonly OpenRemediationTaskWarning[]
  /** Required focus-step capabilities unavailable on this machine (on claim refusal or mid-task step transition). */
  missingRequiredCapabilities?: readonly MissingStepCapabilities[]
  /** Actionable reassignment guidance when required focus-step capabilities are unavailable on this machine. */
  reassignmentHint?: string
  /** Stale open requests of confirmed `not-running` sessions concluded during task close, release, or handoff (`SRQ-RAT-232`). */
  concludedStaleRequests?: readonly ConcludedStaleTaskRequest[]
  /** Open task-linked requests of other sessions left untouched because the session is live or unprobed (`SRQ-RAT-232`). */
  openLinkedRequests?: readonly OpenLinkedTaskRequest[]
}

/** The identity of a writer, used to fence writes against a stale claim. */
export interface WriteGuard {
  /** The session that performs the write. */
  sessionId?: string
  /** The fencing token the writer believes it holds. */
  attempt?: number
  /** Take over the task regardless of the claim - the operator's override. */
  force?: boolean
}

/** The options of a write: who writes, and with which clock. */
export interface WriteOptions extends WriteGuard {
  /** The clock of the operation (the tests pin it). */
  now?: Date
  /**
   * The predecessors the caller saw - the write is refused when they have moved on.
   *
   * The set is compared with the one the stored task carries, so the check is exact against
   * the state the write is based on. `undefined` means the caller did not care.
   */
  expectBlockedBy?: string[]
}

/**
 * Refuse a write that does not come from the holder of the claim.
 *
 * The fence holds only while the lease is alive: an expired lease belongs to nobody, and
 * the task is up for a fresh claim.
 */
export function checkFence(task: Task, guard: WriteGuard | undefined, nowMs: number): string | undefined {
  if (!guard || guard.force) return undefined
  const claim = task.claim
  if (!claim || !isClaimActive(claim, nowMs)) return undefined
  if (guard.sessionId !== undefined && guard.sessionId !== claim.sessionId) {
    return `Task ${task.id} is claimed by session ${claim.sessionId}; a write from ${guard.sessionId} is fenced.`
  }
  if (guard.attempt !== undefined && guard.attempt < claim.attempt) {
    return `Task ${task.id} is claimed with attempt ${claim.attempt}; the write carries the stale attempt ${guard.attempt}.`
  }
  return undefined
}
