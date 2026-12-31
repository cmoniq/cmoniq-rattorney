import type { Store } from "../store/types.js"
import { roomPlanIncludesNow } from "./room-plan.js"
import { listOngoingTasks, ongoingConflictsOf } from "./task-conflicts.js"
import { isHandoffFuture, isHandoffHuman } from "./task-handoff.js"
import { evaluateTaskEligibility } from "./task-eligibility.js"
import { isClaimActive, isTerminalStatus, type Task, type TaskStatus } from "./work-model.js"

/**
 * Canonical derived task classification (`1A + 2A + 3A`).
 *
 * Stored `TaskStatus` records lifecycle intent (`backlog`, `open`, `ongoing`, `blocked`, or
 * terminal). Actual execution readiness depends on live graph and runtime facts (`blockedBy`
 * predecessors, explicit `veto`, lease expiry, and batch `roomPlan` windows). One module owns
 * that derivation so UI views, CLI, MCP, and `/supervise/*` agree on every task.
 */

/** Legacy terminal status strings still present in older stores prior to status migration. */
export const LEGACY_CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set(["closed", "wont-do"])

/**
 * Mutually exclusive derived execution bucket of a task.
 *
 * - `blocked`: requires human intervention (manual `blocked`, deadlocked dependency on a
 *   missing/dropped/declined/superseded predecessor, transitively blocked predecessor, or veto).
 * - `ongoing`: work has been claimed (`status === "ongoing"`); expired leases remain in
 *   `ongoing` with `leaseExpired: true` and `holdReasons: ["stale-lease"]` so in-flight work
 *   stays visible as started while remaining reclaimable.
 * - `open`: actionable right now (stored `open`, unblocked, unvetoed, and in quota window if batched).
 * - `waiting`: expected automatic wait (unfinished non-blocked `blockedBy` predecessors, or
 *   batched task waiting for a `quotapus` 5h/next-week window).
 * - `backlog`: intentionally parked, deferred, or future `wakeUp`-gated work.
 * - `closed`: terminal (`resolved`, `dropped`, `declined`, `superseded`, or legacy closed).
 */
export type EffectiveTaskStatus =
  | "blocked"
  | "ongoing"
  | "open"
  | "waiting"
  | "backlog"
  | "closed"

/** All effective task statuses in display/priority order. */
export const EFFECTIVE_TASK_STATUSES: readonly EffectiveTaskStatus[] = [
  "blocked",
  "ongoing",
  "open",
  "waiting",
  "backlog",
  "closed",
]

/** Unfinished effective task statuses in board/priority order. */
export const ACTIVE_EFFECTIVE_TASK_STATUSES: readonly Exclude<EffectiveTaskStatus, "closed">[] = [
  "blocked",
  "ongoing",
  "open",
  "waiting",
  "backlog",
]

/** Canonical sort priority for effective task statuses (most urgent first). */
export const EFFECTIVE_STATUS_SORT_ORDER: Readonly<Record<EffectiveTaskStatus, number>> = {
  blocked: 0,
  ongoing: 1,
  open: 2,
  waiting: 3,
  backlog: 4,
  closed: 5,
}

/** Structured reason(s) explaining why a task is blocked, waiting, stale-leased, wake-up gated, or handed off. */
export type TaskHoldReason =
  | "manual-block"
  | "deadlocked-predecessor"
  | "blocked-predecessor"
  | "vetoed"
  | "predecessors"
  | "quota-window"
  | "stale-lease"
  | "wake-up"
  | "handoff-wait"
  | "human-handoff"
  | "conflicting-task"

/** Options governing task classification (mirrors `evaluateTaskEligibility`). */
export interface ClassifyTaskOptions {
  readonly ignoreRoomPlan?: boolean
  /** Caller session id for session-aware reservation eligibility (`SRQ-RAT-220`). */
  readonly sessionId?: string
}

/** Derived classification result for one task at a point in time. */
export interface TaskClassification {
  readonly effectiveStatus: EffectiveTaskStatus
  readonly holdReasons: readonly TaskHoldReason[]
  readonly unresolvedBlockersCount: number
  readonly deadlockedBlockersCount: number
  readonly blockedPredecessorsCount: number
  readonly claimActive: boolean
  readonly leaseExpired: boolean
  readonly isReady: boolean
  readonly canClaim: boolean
  readonly reservedBySelf: boolean
  readonly reservedByOther: boolean
}

/** Whether a stored task status is terminal (including defensive handling of legacy closed values). */
export function isClosedTaskStatus(status: string): boolean {
  return isTerminalStatus(status as TaskStatus) || LEGACY_CLOSED_TASK_STATUSES.has(status)
}

/** Whether a string is one of the canonical `EffectiveTaskStatus` values. */
export function isEffectiveTaskStatus(value: string): value is EffectiveTaskStatus {
  return (EFFECTIVE_TASK_STATUSES as readonly string[]).includes(value)
}

function appendBlockerReasons(
  reasons: TaskHoldReason[],
  deadlockedBlockersCount: number,
  blockedPredecessorsCount: number,
  normalWaitingBlockersCount: number,
): void {
  if (deadlockedBlockersCount > 0) reasons.push("deadlocked-predecessor")
  if (blockedPredecessorsCount > 0) reasons.push("blocked-predecessor")
  if (normalWaitingBlockersCount > 0) reasons.push("predecessors")
}

function classifyWithContext(
  task: Task,
  byId: ReadonlyMap<string, Task>,
  nowMs: number,
  options: ClassifyTaskOptions,
  memo: Map<string, TaskClassification>,
  visiting: Set<string>,
): { readonly result: TaskClassification; readonly sawCycle: boolean } {
  const cached = memo.get(task.id)
  if (cached) return { result: cached, sawCycle: false }

  visiting.add(task.id)
  let unresolvedBlockersCount = 0
  let deadlockedBlockersCount = 0
  let blockedPredecessorsCount = 0
  let normalWaitingBlockersCount = 0
  let sawCycle = false

  for (const predId of task.blockedBy) {
    const pred = byId.get(predId)
    if (pred?.status === "resolved") continue
    unresolvedBlockersCount += 1
    if (!pred || isClosedTaskStatus(pred.status)) {
      deadlockedBlockersCount += 1
      continue
    }
    if (visiting.has(predId)) {
      deadlockedBlockersCount += 1
      sawCycle = true
      continue
    }
    const sub = classifyWithContext(pred, byId, nowMs, options, memo, visiting)
    if (sub.sawCycle) {
      sawCycle = true
      deadlockedBlockersCount += 1
    } else if (sub.result.effectiveStatus === "blocked") {
      blockedPredecessorsCount += 1
    } else {
      normalWaitingBlockersCount += 1
    }
  }
  visiting.delete(task.id)

  if (isClosedTaskStatus(task.status)) {
    const result: TaskClassification = {
      effectiveStatus: "closed",
      holdReasons: [],
      unresolvedBlockersCount,
      deadlockedBlockersCount,
      blockedPredecessorsCount,
      claimActive: false,
      leaseExpired: false,
      isReady: false,
      canClaim: false,
      reservedBySelf: false,
      reservedByOther: false,
    }
    if (!sawCycle) memo.set(task.id, result)
    return { result, sawCycle }
  }

  const claimActive = isClaimActive(task.claim, nowMs)
  const leaseExpired = task.status === "ongoing" && !claimActive
  const handoffFuture = isHandoffFuture(task.handoff, nowMs)
  const handoffHuman = isHandoffHuman(task.handoff)
  const eligibility = evaluateTaskEligibility(task, byId, nowMs, options)
  const isReady = eligibility.isReady
  const holdReasons: TaskHoldReason[] = []
  let effectiveStatus: EffectiveTaskStatus

  if (task.status === "blocked") {
    effectiveStatus = "blocked"
    holdReasons.push("manual-block")
    if (task.veto) holdReasons.push("vetoed")
    appendBlockerReasons(holdReasons, deadlockedBlockersCount, blockedPredecessorsCount, normalWaitingBlockersCount)
    if (task.wakeUp) holdReasons.push("wake-up")
    if (handoffFuture) holdReasons.push("handoff-wait")
    if (handoffHuman) holdReasons.push("human-handoff")
  } else if (task.status === "backlog") {
    if (task.veto) {
      effectiveStatus = "blocked"
      holdReasons.push("vetoed")
    } else {
      effectiveStatus = "backlog"
    }
    appendBlockerReasons(holdReasons, deadlockedBlockersCount, blockedPredecessorsCount, normalWaitingBlockersCount)
    if (task.wakeUp) holdReasons.push("wake-up")
    if (handoffFuture) holdReasons.push("handoff-wait")
    if (handoffHuman) holdReasons.push("human-handoff")
  } else if (task.status === "ongoing") {
    if (task.veto) {
      effectiveStatus = "blocked"
      holdReasons.push("vetoed")
    } else {
      effectiveStatus = "ongoing"
    }
    if (leaseExpired) holdReasons.push("stale-lease")
    appendBlockerReasons(holdReasons, deadlockedBlockersCount, blockedPredecessorsCount, normalWaitingBlockersCount)
    if (handoffFuture) holdReasons.push("handoff-wait")
    if (handoffHuman) holdReasons.push("human-handoff")
  } else {
    const waitingForQuota = Boolean(
      task.batch && !options.ignoreRoomPlan && !roomPlanIncludesNow(task.batch.roomPlan, nowMs),
    )
    const conflictOngoing = ongoingConflictsOf(task, byId.values()).length > 0
    if (task.veto) holdReasons.push("vetoed")
    appendBlockerReasons(holdReasons, deadlockedBlockersCount, blockedPredecessorsCount, normalWaitingBlockersCount)
    if (waitingForQuota) holdReasons.push("quota-window")
    if (conflictOngoing) holdReasons.push("conflicting-task")
    if (handoffFuture) holdReasons.push("handoff-wait")
    if (handoffHuman) holdReasons.push("human-handoff")

    if (task.veto || deadlockedBlockersCount > 0 || blockedPredecessorsCount > 0) {
      effectiveStatus = "blocked"
    } else if (claimActive) {
      effectiveStatus = "ongoing"
    } else if (handoffFuture) {
      effectiveStatus = "waiting"
    } else if (handoffHuman) {
      effectiveStatus = "blocked"
    } else if (unresolvedBlockersCount > 0 || waitingForQuota || conflictOngoing) {
      effectiveStatus = "waiting"
    } else {
      effectiveStatus = "open"
    }
  }

  const result: TaskClassification = {
    effectiveStatus,
    holdReasons,
    unresolvedBlockersCount,
    deadlockedBlockersCount,
    blockedPredecessorsCount,
    claimActive,
    leaseExpired,
    isReady,
    canClaim: eligibility.canClaim,
    reservedBySelf: eligibility.reservedBySelf,
    reservedByOther: eligibility.reservedByOther,
  }
  if (!sawCycle) memo.set(task.id, result)
  return { result, sawCycle }
}

/** Classify a single task against the resolved predecessor map. */
export function classifyTask(
  task: Task,
  dependencies: ReadonlyMap<string, Task> = new Map([[task.id, task]]),
  nowMs: number = Date.now(),
  options: ClassifyTaskOptions = {},
): TaskClassification {
  const byId = dependencies.has(task.id)
    ? dependencies
    : new Map<string, Task>([...dependencies, [task.id, task]])
  return classifyWithContext(task, byId, nowMs, options, new Map(), new Set()).result
}

/** Classify a batch of tasks with shared memoization across their predecessor graph. */
export function classifyTasks(
  tasks: readonly Task[],
  dependencies?: ReadonlyMap<string, Task>,
  nowMs: number = Date.now(),
  options: ClassifyTaskOptions = {},
): Map<string, TaskClassification> {
  const byId = dependencies
    ? new Map<string, Task>(dependencies)
    : new Map<string, Task>()
  for (const task of tasks) {
    if (!byId.has(task.id)) byId.set(task.id, task)
  }
  const memo = new Map<string, TaskClassification>()
  const out = new Map<string, TaskClassification>()
  for (const task of tasks) {
    out.set(task.id, classifyWithContext(task, byId, nowMs, options, memo, new Set()).result)
  }
  return out
}

/**
 * Load what the classification of `tasks` depends on: every transitive `blockedBy` predecessor
 * missing from `tasks` via targeted ID lookups, and for an `open` task every `ongoing` task,
 * because any of them can conflict with it.
 *
 * Ensures filtered listings (e.g. `--project alpha`) still inspect cross-project predecessors
 * accurately instead of mistaking unloaded tasks for missing/deadlocked blockers.
 */
export async function loadPredecessorClosure(
  store: Store,
  tasks: readonly Task[],
): Promise<Map<string, Task>> {
  const byId = new Map<string, Task>(tasks.map((task) => [task.id, task]))
  const requested = new Set<string>(byId.keys())
  let frontier = Array.from(
    new Set(tasks.flatMap((task) => task.blockedBy).filter((id) => !requested.has(id))),
  )
  while (frontier.length > 0) {
    for (const id of frontier) requested.add(id)
    const fetched = await store.listTasks({ ids: frontier })
    const nextFrontier: string[] = []
    for (const doc of fetched) {
      byId.set(doc.value.id, doc.value)
      for (const dep of doc.value.blockedBy) {
        if (!requested.has(dep)) nextFrontier.push(dep)
      }
    }
    frontier = Array.from(new Set(nextFrontier))
  }
  if (tasks.some((task) => task.status === "open")) {
    for (const ongoing of await listOngoingTasks(store)) {
      if (!byId.has(ongoing.id)) byId.set(ongoing.id, ongoing)
    }
  }
  return byId
}
