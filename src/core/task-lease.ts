import type { Store } from "../store/types.js"
import type { ShareLeftReader } from "./quotapus-limits.js"
import {
  observeExpiredReservation,
  observeReservationClaimedByHolder,
  recordRivalClaimRefusal,
  type ReservationTelemetryOrigin,
} from "./reservation-telemetry.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import {
  DEFAULT_LEASE_MS,
  isClaimActive,
  isTerminalStatus,
  type Task,
  type TaskBatch,
  type TaskClaim,
  type TaskFocusStep,
  type TaskNote,
  type TaskStatus,
} from "./work-model.js"
import { evaluateTaskEligibility } from "./task-eligibility.js"
import { firstUnfinishedFocusStepIndex, type AbilityCatalogData } from "./task-focus.js"
import {
  buildTaskHandoff,
  validateReleaseHandoffArgs,
  type TaskHandoffInput,
} from "./task-handoff.js"
import { appendNote } from "./task-notes.js"
import { leaseLengthMs } from "./session-lease-renewal.js"
import { checkFence, type WorkOutcome } from "./work-outcome.js"
import { writeTask } from "./work-store.js"
import {
  listOngoingTasks,
  parallelClaimNotice,
  verifyPostWriteTaskConflicts,
} from "./task-conflicts.js"

/** The parameters of a claim: the task, the session that claims it and the length of the lease. */
export interface ClaimParams {
  taskId: string
  sessionId: string
  worktree?: string
  branch?: string
  /** The lifetime of the lease (default 30 minutes). */
  leaseMs?: number
  now?: Date
  /** Claim the task even when its predecessors are not closed. */
  ignoreDependencies?: boolean
  /** Claim the task even when an active structured handoff has a future `after` or `to: "human"` (`SRQ-RAT-211`). */
  ignoreHandoff?: boolean
  /** Claims beside a conflicting task that is being worked on: only after the user has agreed, never by a worker. */
  parallel?: boolean
  /** Caller surface for structured reservation telemetry (`cli`, `mcp`, `http`). */
  origin?: ReservationTelemetryOrigin
  /** Optional ability catalog supplied by a remote worker claiming over `/supervise/*` (`SRQ-RAT-182`, `SRQ-RAT-201`). */
  abilityCatalog?: AbilityCatalogData
}

/** The parameters of a lease renewal: the task, the session that holds the claim, the new lease. */
export interface RenewLeaseParams {
  taskId: string
  sessionId: string
  leaseMs?: number
  now?: Date
}

/** The parameters of a release (optionally carrying an atomic structured handoff, `SRQ-RAT-210`). */
export interface ReleaseParams {
  taskId: string
  sessionId?: string
  attempt?: number
  force?: boolean
  /** Optional structured handoff recorded atomically with the release (`SRQ-RAT-210`). */
  handoff?: TaskHandoffInput
  /** Optional longer note text appended as a `handoff` note (defaults to `handoff.summary`). */
  note?: string
  /** Optional unfinished non-`ongoing` target status (`open`, `backlog`, or `blocked`). */
  status?: TaskStatus
  now?: Date
}

/** The outcome of a release alongside the pre-release task state. */
export interface TaskReleaseResult {
  readonly outcome: WorkOutcome<Task>
  readonly before?: Task
}

/**
 * The lease of a task: the claim, its renewal and its release.
 *
 * The lease is the half of a task that belongs to a session: the claim carries the attempt
 * token that fences a zombie write, and the release keeps that token alive so that a stale
 * holder cannot pass the fence of the next claim.
 */
export class TaskLease {
  constructor(
    private readonly store: Store,
    private readonly shareLeftReader: ShareLeftReader,
    private readonly checkCapabilities?: (
      task: Task,
      catalogOverride?: AbilityCatalogData,
    ) => WorkOutcome<Task> | undefined,
  ) {}

  /**
   * Claim a task for a session.
   *
   * The claim carries a lease (30 minutes by default) and the fencing token `attempt`.
   * A lease that ran out is reclaimed lazily: the new claim gets the next attempt, and the
   * stale holder can no longer write.
   */
  async claim(params: ClaimParams): Promise<WorkOutcome<Task>> {
    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
    }
    const task = stored.value

    const invalidLease = refusedLeaseLength(params.leaseMs, task.id)
    if (invalidLease) {
      return { ok: false, reason: "invalid-target", detail: invalidLease }
    }

    observeExpiredReservation({ task, nowMs, operation: "claim_task", origin: params.origin })

    const parallel = params.parallel === true
    const dependencies = new Map<string, Task>([[task.id, task]])
    const mayNeedStoreChecks =
      !isTerminalStatus(task.status) &&
      !task.veto &&
      task.status !== "backlog" &&
      task.status !== "blocked"
    if (mayNeedStoreChecks) {
      if (!params.ignoreDependencies && task.blockedBy.length > 0) {
        for (const dep of await this.store.listTasks({ ids: task.blockedBy })) {
          dependencies.set(dep.value.id, dep.value)
        }
      }
      if (task.status === "open" || parallel) {
        for (const ongoing of await listOngoingTasks(this.store)) {
          dependencies.set(ongoing.id, dependencies.get(ongoing.id) ?? ongoing)
        }
      }
    }

    const eligibility = evaluateTaskEligibility(task, dependencies, nowMs, {
      sessionId: params.sessionId,
      ignoreDependencies: params.ignoreDependencies,
      ignoreHandoff: params.ignoreHandoff,
      ignoreRoomPlan: true,
      parallel,
    })
    if (!eligibility.canClaim && eligibility.claimRefusal) {
      if (eligibility.claimRefusal.blocker === "reserved-by-other" && task.reservation) {
        recordRivalClaimRefusal(task, task.reservation)
      }
      return { ok: false, reason: eligibility.claimRefusal.reason, detail: eligibility.claimRefusal.detail }
    }

    const capabilityRefusal = this.checkCapabilities?.(task, params.abilityCatalog)
    if (capabilityRefusal) return capabilityRefusal

    // A live claim of the same session is a renewal: the lease moves, the attempt stays.
    const existing = task.claim
    const renewal = eligibility.isRenewal
    const conflicts = eligibility.ongoingConflicts
    const parallelWith = parallel ? conflicts.map((other) => other.id) : renewal ? existing?.parallelWith : undefined
    const leaseMs = params.leaseMs ?? (renewal && existing ? leaseLengthMs(existing) : DEFAULT_LEASE_MS)
    const worktree = params.worktree ?? existing?.worktree
    const branch = params.branch ?? existing?.branch
    const claim: TaskClaim = {
      sessionId: params.sessionId,
      ...(worktree ? { worktree } : {}),
      ...(branch ? { branch } : {}),
      claimedAt: renewal && existing ? existing.claimedAt : nowIso(params.now),
      leaseExpiresAt: new Date(nowMs + leaseMs).toISOString(),
      leaseMs,
      attempt: renewal && existing ? existing.attempt : (existing?.attempt ?? 0) + 1,
      ...(parallelWith?.length ? { parallelWith } : {}),
    }
    // The share left of the week is the room the batch task runs in: the claim records it,
    // so the close can measure what the task used of it. A batch task without a model of
    // quotapus has no subscription to ask about, and a task that is not batch work has no
    // room at all.
    const batch = task.batch ? await this.batchWithShareLeft(task.batch, "shareLeftAtClaim") : undefined
    const stamp = nowIso(params.now)
    const taskFocus = activateFirstUnfinishedFocusStep(task.taskFocus, stamp)
    const next: Task = {
      ...task,
      status: "ongoing",
      claim,
      ...(batch ? { batch } : {}),
      ...(taskFocus ? { taskFocus } : {}),
      updatedAt: stamp,
    }
    // Claiming a task clears its active structured handoff while preserving handoff notes and version history (`SRQ-RAT-210`).
    delete next.handoff
    delete next.reservation
    const needsPostWriteConflictCheck = task.status === "open" && !parallel
    const wasDegradedBeforeWrite = this.store.degraded === true
    const written = await writeTask(this.store, next, stored.rev, { before: task, sessionId: params.sessionId })
    if (!written.ok) return written

    if (needsPostWriteConflictCheck) {
      const conflictRefusal = await verifyPostWriteTaskConflicts(
        this.store,
        task,
        written.value ?? next,
        claim,
        wasDegradedBeforeWrite,
        nowIso(params.now),
      )
      if (conflictRefusal) return conflictRefusal
    }

    if (eligibility.reservedBySelf && task.reservation) {
      observeReservationClaimedByHolder({
        task,
        reservation: task.reservation,
        nowMs,
        origin: params.origin,
      })
    }
    if (conflicts.length === 0) return written
    return { ...written, parallelNotice: parallelClaimNotice(next, conflicts) }
  }

  /** Extend the lease of a live claim without changing the attempt token or shortening the lease. */
  async renew(params: RenewLeaseParams): Promise<WorkOutcome<Task>> {
    const nowMs = clockMs(params.now)
    const stored = await this.store.getTask(params.taskId)
    if (!stored) {
      return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
    }
    const task = stored.value
    const invalidLease = refusedLeaseLength(params.leaseMs, task.id)
    if (invalidLease) {
      return { ok: false, reason: "invalid-target", detail: invalidLease }
    }
    if (isTerminalStatus(task.status)) {
      return {
        ok: false,
        reason: "closed",
        detail: `Task ${task.id} is ${task.status} and its lease cannot be renewed.`,
      }
    }
    const claim = task.claim
    if (!claim) {
      return { ok: false, reason: "expired", detail: `Task ${task.id} carries no claim.` }
    }
    if (claim.sessionId !== params.sessionId) {
      return {
        ok: false,
        reason: "fenced",
        detail: `Task ${task.id} is claimed by session ${claim.sessionId}.`,
      }
    }
    if (!isClaimActive(claim, nowMs)) {
      return {
        ok: false,
        reason: "expired",
        detail: `The lease of task ${task.id} ran out at ${claim.leaseExpiresAt}; claim the task again.`,
      }
    }
    const leaseMs = params.leaseMs ?? leaseLengthMs(claim)
    const next: Task = {
      ...task,
      claim: { ...claim, leaseExpiresAt: new Date(renewedExpiryMs(claim, nowMs, leaseMs)).toISOString(), leaseMs },
      updatedAt: nowIso(params.now),
    }
    return await writeTask(this.store, next, stored.rev, { before: task, sessionId: params.sessionId })
  }

  /**
   * Give a claim back.
   *
   * The claim record stays with an expired lease: the `attempt` counter is the fencing
   * token of the task and must not restart at 1 after a release, or a stale writer could
   * pass the fence of the next claim.
   */
  async release(params: ReleaseParams): Promise<TaskReleaseResult> {
    const nowMs = clockMs(params.now)
    const validated = validateReleaseHandoffArgs(params)
    if (!validated.ok) return { outcome: validated.outcome }

    const stored = await this.store.getTask(params.taskId)
    if (!stored) return { outcome: { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` } }
    const task = stored.value
    const claim = task.claim
    const hasHandoffMutation =
      validated.handoff !== undefined || validated.noteText !== undefined || params.status !== undefined

    // Plain release of a task that carries no claim is a no-op, not an error.
    if (!claim && !hasHandoffMutation) return { outcome: { ok: true, value: task }, before: task }
    if (hasHandoffMutation && isTerminalStatus(task.status)) {
      return {
        outcome: { ok: false, reason: "invalid-target", detail: `Task ${task.id} is ${task.status} (terminal) and cannot record a structured handoff.` },
        before: task,
      }
    }
    const fence = checkFence(task, params, nowMs)
    if (fence) return { outcome: { ok: false, reason: "fenced", detail: fence }, before: task }

    const stamp = nowIso(params.now)
    const taskFocus = deactivateActiveFocusStep(task.taskFocus, stamp)
    const nextStatus: TaskStatus = params.status ?? (task.status === "ongoing" ? "open" : task.status)
    const resolvedNoteText = validated.noteText ?? validated.handoff?.summary
    const nextNotes: TaskNote[] =
      resolvedNoteText !== undefined
        ? appendNote(task.notes, { at: stamp, kind: "handoff", text: resolvedNoteText })
        : task.notes
    const next: Task = {
      ...task,
      status: nextStatus,
      ...(claim ? { claim: { ...claim, leaseExpiresAt: stamp } } : {}),
      ...(taskFocus ? { taskFocus } : {}),
      ...(validated.handoff ? { handoff: buildTaskHandoff(validated.handoff, stamp, params.sessionId) } : {}),
      notes: nextNotes,
      updatedAt: stamp,
    }
    const outcome = await writeTask(this.store, next, stored.rev, { before: task, sessionId: params.sessionId })
    return { outcome, before: task }
  }

  /**
   * The batch of a task with the share left that quotapus reports.
   *
   * The reading is asked for again on every claim and on every close, because the room
   * of the week moves while the work goes on. When quotapus does not answer the reading
   * says `unknown` with the reason - the claim and the close still land.
   */
  private async batchWithShareLeft(
    batch: TaskBatch,
    field: "shareLeftAtClaim" | "shareLeftAtClose",
  ): Promise<TaskBatch> {
    const reading = await this.shareLeftReader(batch.model)
    return { ...batch, [field]: reading }
  }
}

/**
 * The refusal of a lease length that is not a positive number of minutes.
 *
 * The rule lives here, in the engine, so that every interface answers alike: a lease of
 * zero minutes is a lease that is over before it begins, and the caller that asked for it
 * has to learn that its number does not fit. A length that is not given at all is no
 * number and takes the default.
 */
function refusedLeaseLength(leaseMs: number | undefined, taskId: string): string | undefined {
  if (leaseMs === undefined) return undefined
  if (Number.isFinite(leaseMs) && leaseMs > 0) return undefined
  return `The lease of task ${taskId} lasts a positive number of minutes, but got ${leaseMs}.`
}

/**
 * The moment a renewed lease ends: the later of the requested lease and the lease it replaces.
 *
 * A renewal extends a lease; it never shortens one. A lease that already reaches further
 * than the requested one keeps its reach.
 */
function renewedExpiryMs(claim: TaskClaim, nowMs: number, leaseMs: number): number {
  const requested = nowMs + leaseMs
  const current = Date.parse(claim.leaseExpiresAt)
  if (Number.isNaN(current)) return requested
  return Math.max(requested, current)
}

/** Activate the first unfinished focus step on claim, leaving finished steps untouched. */
function activateFirstUnfinishedFocusStep(
  steps: readonly TaskFocusStep[] | undefined,
  stamp: string,
): readonly TaskFocusStep[] | undefined {
  if (!steps || steps.length === 0) return undefined
  const activeIdx = firstUnfinishedFocusStepIndex(steps)
  if (activeIdx === -1) return steps
  return steps.map((step, index) => {
    if (index === activeIdx) {
      return { ...step, status: "active", updatedAt: stamp }
    }
    if (step.status === "active") {
      return { ...step, status: "pending", updatedAt: stamp }
    }
    return { ...step }
  })
}

/** Return any active focus step to pending on release while preserving completed/skipped steps. */
function deactivateActiveFocusStep(
  steps: readonly TaskFocusStep[] | undefined,
  stamp: string,
): readonly TaskFocusStep[] | undefined {
  if (!steps || steps.length === 0) return undefined
  if (!steps.some((step) => step.status === "active")) return steps
  return steps.map((step) =>
    step.status === "active" ? { ...step, status: "pending", updatedAt: stamp } : { ...step },
  )
}
