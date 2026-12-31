import { cloneTaskDelivery, type TaskDelivery } from "./task-delivery.js"
import { cloneTaskHandoff, type TaskHandoff } from "./task-handoff.js"
import { cloneTaskLinks, type TaskLink } from "./task-links.js"
import { deriveShortTaskId } from "./task-short-id.js"
import {
  classifyTask,
  type EffectiveTaskStatus,
  type TaskClassification,
  type TaskHoldReason,
} from "./task-classification.js"
import { cloneTaskWakeUp, type TaskWakeUp } from "./task-wakeup.js"
import type { ShareLeftReading } from "./quotapus-limits.js"
import { roomPlanIncludesNow } from "./room-plan.js"
import type { RoomPlan } from "./room-plan.js"
import type { MissingStepCapabilities, TaskCapabilityAssessment } from "./task-focus.js"
import {
  isReservationActive,
  type Incident,
  type Task,
  type TaskFocusStep,
  type TaskReservation,
  type TaskVerificationItem,
  type TaskVeto,
} from "./work-model.js"

/**
 * The compact view of a task: what a listing may show.
 *
 * The context budget of an agent is the scarce resource here - a listing of thirty tasks must
 * not carry thirty bodies and thirty note lists. The summary therefore holds the fields that
 * decide the next action (state, dependencies, claim, open checks) and nothing else; the full
 * record stays behind `get_task`.
 *
 * One module owns that decision, so the CLI and the two adapters cannot drift apart.
 */

/** The counts of a task's "done when" checklist. */
export interface TaskVerificationSummary {
  total: number
  passed: number
  failed: number
  skipped: number
  pending: number
}

/** The claim of a task, without the fields a listing does not need. */
export interface TaskClaimSummary {
  sessionId: string
  worktree?: string
  branch?: string
  claimedAt: string
  leaseExpiresAt: string
  attempt: number
}

/**
 * The batch marking of a task in the compact view.
 *
 * Only the fields that decide the next action are here: the model that runs the task, the
 * share of the week it is expected to use, and whether its room plan holds the current
 * window. The readings of the share left stay out - they are written at the claim and at
 * the close, and `get_task` carries them.
 */
export interface TaskBatchSummary {
  /** The quotapus model that runs the task. */
  model: string
  /** The share of the weekly window the task is expected to use. */
  roomEstimate: number
  /** When true, only an isolated-agent worker may start this batch task (`SRQ-TKB-027`). */
  requiresIsolation?: boolean
  /** The kind of the room plan of the task. */
  roomPlanKind?: RoomPlan["kind"]
  /** The stored room plan of the task, when planned by quotapus. */
  roomPlan?: RoomPlan
  /** Whether the room plan of the task holds the current 5-hour window. */
  readyNow?: boolean
}

/** Compact summary of a task's ordered focus steps. */
export interface TaskFocusSummary {
  total: number
  /** 1-based index of the currently active step, if any. */
  activeStep?: number
  completed: number
  skipped: number
  pending: number
}

/** A task without its body and its notes. */
export interface TaskSummary {
  id: string
  /** The short id of the task - the form a commit header names it by. */
  shortId: string
  title: string
  status: Task["status"]
  /** Derived mutually exclusive execution bucket (`blocked`, `ongoing`, `open`, `waiting`, `backlog`, `closed`). */
  effectiveStatus?: EffectiveTaskStatus
  /** Structured reasons explaining why a task is blocked, waiting, stale-leased, or wake-up gated. */
  holdReasons?: TaskHoldReason[]
  /** Whether the task is ready for the caller session under the canonical eligibility rule. */
  isReady?: boolean
  project: string
  chain?: string
  tags?: string[]
  blockedBy: string[]
  conflictsWith?: string[]
  /** Active 5-minute reservation, omitted once expired (`SRQ-RAT-220`). */
  reservation?: TaskReservation
  claim?: TaskClaimSummary
  /** The batch marking - only for a task that quotapus runs. */
  batch?: TaskBatchSummary
  /** Saved delivery checkpoint when present, allowing worker hosts to check host affinity on ready listings. */
  delivery?: TaskDelivery
  /** Compact summary of ordered focus steps, when present. */
  taskFocusSummary?: TaskFocusSummary
  /** Required step capabilities unavailable in this machine's ability catalog (derived locally; SRQ-RAT-182). */
  missingRequiredCapabilities?: readonly MissingStepCapabilities[]
  /** Actionable reassignment guidance when `missingRequiredCapabilities` is non-empty. */
  reassignmentHint?: string
  /** Optional wake-up trigger on a waiting task. */
  wakeUp?: TaskWakeUp
  /** Compact structured handoff when present (`SRQ-RAT-211`). */
  handoff?: TaskHandoff
  /** Bounded external task links when present (`SRQ-RAT-229`). */
  links?: TaskLink[]
  /** Recorded developer veto hold when present (`SRQ-RAT-207`). */
  veto?: TaskVeto
  verificationSummary: TaskVerificationSummary
  /** ISO-8601 timestamp when the task was created. */
  createdAt: string
}

/** An incident without its free text. */
export interface IncidentSummary {
  id: string
  title: string
  severity: Incident["severity"]
  status: Incident["status"]
  project: string
  tags?: string[]
  remediationTaskIds: string[]
  createdAt: string
  updatedAt: string
}

/** Count the focus steps of a task by status and active position. */
export function summarizeTaskFocus(steps: readonly TaskFocusStep[]): TaskFocusSummary {
  let completed = 0
  let skipped = 0
  let pending = 0
  let activeStep: number | undefined
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (step.status === "completed") completed += 1
    else if (step.status === "skipped") skipped += 1
    else if (step.status === "active") activeStep = i + 1
    else pending += 1
  }
  return {
    total: steps.length,
    ...(activeStep !== undefined ? { activeStep } : {}),
    completed,
    skipped,
    pending,
  }
}

/** Count the checklist of a task by status. */
export function summarizeVerification(items: TaskVerificationItem[]): TaskVerificationSummary {
  const summary: TaskVerificationSummary = { total: items.length, passed: 0, failed: 0, skipped: 0, pending: 0 }
  for (const item of items) {
    if (item.status === "passed") summary.passed += 1
    else if (item.status === "failed") summary.failed += 1
    else if (item.status === "skipped") summary.skipped += 1
    else summary.pending += 1
  }
  return summary
}

/** The compact view of a task - the body and the notes stay out. */
export function summarizeTask(
  task: Task,
  classification?: TaskClassification,
  nowMs: number = Date.now(),
  capabilityAssessment?: TaskCapabilityAssessment,
): TaskSummary {
  const derived =
    classification ??
    (task.blockedBy.length === 0 && !task.conflictsWith?.length
      ? classifyTask(task, new Map([[task.id, task]]), nowMs)
      : undefined)
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    status: task.status,
    ...(derived
      ? {
          effectiveStatus: derived.effectiveStatus,
          holdReasons: [...derived.holdReasons],
          isReady: derived.isReady,
        }
      : {}),
    project: task.project,
    ...(task.chain ? { chain: task.chain } : {}),
    ...(task.tags && task.tags.length > 0 ? { tags: [...task.tags] } : {}),
    blockedBy: [...task.blockedBy],
    ...(task.conflictsWith?.length ? { conflictsWith: [...task.conflictsWith] } : {}),
    ...(isReservationActive(task.reservation, nowMs) ? { reservation: { ...task.reservation } } : {}),
    ...(task.claim
      ? {
          claim: {
            sessionId: task.claim.sessionId,
            ...(task.claim.worktree ? { worktree: task.claim.worktree } : {}),
            ...(task.claim.branch ? { branch: task.claim.branch } : {}),
            claimedAt: task.claim.claimedAt,
            leaseExpiresAt: task.claim.leaseExpiresAt,
            attempt: task.claim.attempt,
          },
        }
      : {}),
    ...(task.batch
      ? {
          batch: {
            model: task.batch.model,
            roomEstimate: task.batch.roomEstimate,
            ...(task.batch.requiresIsolation ? { requiresIsolation: true } : {}),
            ...(task.batch.roomPlan
              ? { roomPlanKind: task.batch.roomPlan.kind, roomPlan: task.batch.roomPlan }
              : {}),
            readyNow: roomPlanIncludesNow(task.batch.roomPlan, nowMs),
          },
        }
      : {}),
    ...(task.delivery ? { delivery: cloneTaskDelivery(task.delivery) } : {}),
    ...(task.taskFocus && task.taskFocus.length > 0
      ? { taskFocusSummary: summarizeTaskFocus(task.taskFocus) }
      : {}),
    ...(capabilityAssessment && !capabilityAssessment.available
      ? {
          missingRequiredCapabilities: capabilityAssessment.missing,
          ...(capabilityAssessment.reassignmentHint
            ? { reassignmentHint: capabilityAssessment.reassignmentHint }
            : {}),
        }
      : {}),
    ...(task.wakeUp ? { wakeUp: cloneTaskWakeUp(task.wakeUp) } : {}),
    ...(task.handoff ? { handoff: cloneTaskHandoff(task.handoff) } : {}),
    ...(task.links?.length ? { links: cloneTaskLinks(task.links) } : {}),
    ...(task.veto ? { veto: { ...task.veto } } : {}),
    verificationSummary: summarizeVerification(task.verification),
    createdAt: task.createdAt,
  }
}

/** The compact view of an incident - the evidence and the root cause stay out. */
export function summarizeIncident(incident: Incident): IncidentSummary {
  return {
    id: incident.id,
    title: incident.title,
    severity: incident.severity,
    status: incident.status,
    project: incident.project,
    ...(incident.tags && incident.tags.length > 0 ? { tags: [...incident.tags] } : {}),
    remediationTaskIds: [...incident.remediationTaskIds],
    createdAt: incident.createdAt,
    updatedAt: incident.updatedAt,
  }
}
