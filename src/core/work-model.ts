import type { RequirementContext, RequirementRefs } from "./model.js"
import type { RoomPlan } from "./room-plan.js"
import type { ShareLeftReading } from "./quotapus-limits.js"
import type { TaskRequirementContext } from "./requirement-context.js"
import type { TaskHandoff, TaskHandoffInput } from "./task-handoff.js"
import type { BatchMarking } from "./work-batch.js"

export type { RequirementRefs, RequirementContext }

/**
 * The work objects of rattorney: a task (a piece of work with a done-when checklist) and
 * an incident (a problem under investigation).
 *
 * The two live in two dedicated databases - `rattorney_tasks` and `rattorney_incidents` -
 * because they answer different questions and have different lifecycles.
 */

/** Internal schema version of stored task and incident records. */
export const WORK_SCHEMA_VERSION = 1

/** Default lifetime of a claim: 30 minutes. A claim whose lease ran out is reclaimable. */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000

export type TaskStatus =
  | "backlog"
  | "open"
  | "ongoing"
  | "blocked"
  | "resolved"
  | "dropped"
  | "declined"
  | "superseded"

export type TaskResolution = "completed" | "dropped" | "declined" | "superseded"

export const ALL_TASK_STATUSES: readonly TaskStatus[] = [
  "backlog", "open", "ongoing", "blocked", "resolved", "dropped", "declined", "superseded",
]
export const UNFINISHED_STATUSES: readonly TaskStatus[] = ["backlog", "open", "ongoing", "blocked"]
export const TERMINAL_STATUSES: readonly TaskStatus[] = ["resolved", "dropped", "declined", "superseded"]
export const TASK_RESOLUTIONS: readonly TaskResolution[] = ["completed", "dropped", "declined", "superseded"]

/** Whether a task status is terminal (no further claims or status updates). */
export function isTerminalStatus(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/** Map a close resolution to its resulting terminal task status. */
export function statusForResolution(resolution: TaskResolution): TaskStatus {
  return resolution === "completed" ? "resolved" : resolution
}

export type VerificationStatus = "pending" | "passed" | "failed" | "skipped"
export type FocusStepStatus = "pending" | "active" | "completed" | "skipped"
export type TaskNoteKind = "handoff" | "problem" | "info" | "decision"
export type IncidentSeverity = "low" | "medium" | "high" | "critical"
export type IncidentStatus = "open" | "investigating" | "mitigated" | "resolved"

/** Capability references declared on one focus step (Rizzstructions vocabulary, stored declaratively). */
export interface StepCapabilityRef {
  readonly profile?: string
  readonly abilities?: readonly string[]
}

/** One ordered focus step of a task (1-based position is array index + 1). */
export interface TaskFocusStep {
  readonly label: string
  /** Optional plain-language description of the evidence expected when concluding this step. */
  readonly requiredEvidence?: string
  /** Explicitly required capabilities (mandatory lower-bound lock; checked pre-claim). */
  readonly required?: StepCapabilityRef
  /** Recommended/optional help (delivered when available; never blocks claim or focus_work). */
  readonly recommended?: StepCapabilityRef
  /**
   * Legacy fields retained on older stored tasks (read as `required` whenever `required` is absent;
   * never silently downgraded to optional). Newly written steps store `required` / `recommended`
   * and do not freeze machine-local `resolvedAbilities`.
   */
  readonly profile?: string
  readonly abilities?: readonly string[]
  readonly resolvedAbilities?: readonly string[]
  readonly status: FocusStepStatus
  /** Required non-empty evidence note when status === "completed". */
  readonly evidence?: string
  /** Required non-empty skip reason when status === "skipped". */
  readonly skipReason?: string
  readonly updatedAt?: string
}

/** Input shape for authoring one focus step on create_task / update_task. */
export interface TaskFocusStepInput {
  readonly label: string
  readonly requiredEvidence?: string
  readonly required?: StepCapabilityRef
  readonly recommended?: StepCapabilityRef
  /** Legacy shorthand normalized into `required.profile` (refused if `required.profile` is also set). */
  readonly profile?: string
  /** Legacy shorthand normalized into `required.abilities` (refused if `required.abilities` is also set). */
  readonly abilities?: readonly string[]
}

/** Input shape for concluding or skipping the active focus step of a task. */
export interface FocusStepActionInput {
  /** Optional 1-based step guard; refused if != active step index. */
  readonly step?: number
  readonly action: "conclude" | "skip"
  /** Required non-empty when action === "conclude". */
  readonly evidence?: string
  /** Required non-empty when action === "skip". */
  readonly reason?: string
}

/** One "done when" check of a task. */
export interface TaskVerificationItem {
  revision?: string
  check: string
  status: VerificationStatus
  comment?: string
  updatedAt?: string
}

/**
 * A free-form note appended to a task (handoff context, a problem hit, plain information).
 *
 * A note that repeats the last note of the task counts on it instead of joining it: `count`
 * says how often the note was written and `lastRepeatAt` says when it was written the last
 * time. Both stay absent while the note was written once, so the stored tasks stay readable.
 */
export interface TaskNote {
  at: string
  kind?: TaskNoteKind
  text: string
  /** Structured approval id (required on `decision` notes; `SRQ-RAT-204`). */
  approvalId?: string
  /** 64-char lowercase hex SHA-256 of canonical approved payload (required on `decision` notes). */
  contentHash?: string
  /** How often the note was written - absent while the note was written once. */
  count?: number
  /** The moment of the latest repeat of the note - absent while the note was written once. */
  lastRepeatAt?: string
}

/**
 * The state of a task that the history keeps: the fields a change can touch.
 *
 * The history does not keep everything - the notes, the commits and the claim move on
 * their own and are not versions of the task.
 */
export interface TaskState {
  title: string
  status: TaskStatus
  body: string
  chain?: string
  tags?: string[]
  blockedBy: string[]
  conflictsWith?: string[]
  handoff?: TaskHandoff
  verification: TaskVerificationItem[]
}

/**
 * One state of a task, kept when a later change replaced it.
 *
 * The history of a task is append-only: an entry is never rewritten, so the earlier
 * version of a task stays readable. `at` and `session` name the time and the session of
 * the change that replaced this state - the moment the task looked like this ends.
 */
export interface TaskVersion extends TaskState {
  /** The time of the change that replaced this state. */
  at: string
  /** The session that made the change, when the write named one. */
  session?: string
}

/**
 * The history of a task: its earlier versions in change order, and the current state.
 */
export interface TaskHistory {
  id: string
  title: string
  /** The time the task was created - the start of the first version. */
  createdAt: string
  /** The earlier versions, oldest first. */
  versions: TaskVersion[]
  /** The state of the task now. */
  current: TaskVersion
}

/** The lease a session holds on a task, with the fencing token that rejects stale writes. */
export interface TaskClaim {
  sessionId: string
  worktree?: string
  branch?: string
  claimedAt: string
  leaseExpiresAt: string
  /** The lease length that the claim or its latest renewal named; absent on claims of an older release. */
  leaseMs?: number
  /** Monotonically incremented on every claim/re-claim; acts as a fencing token. */
  attempt: number
  /** The conflicting tasks that were being worked on when the session claimed with `parallel: true`. */
  parallelWith?: string[]
}

/** A short hold on an unclaimed task for the session that opened it. */
export interface TaskReservation {
  sessionId: string
  reservedAt: string
  expiresAt: string
}

/**
 * The batch marking of a task: work that quotapus runs, with its model and its room.
 *
 * The marking carries the plan of quotapus (when the task may run) and the readings of
 * the room left in the subscription (what the task used of the week).
 */
export interface TaskBatch {
  /** The quotapus model that runs the task. */
  model: string
  /** The share of the weekly window the task is expected to use. */
  roomEstimate: number
  /** When true, only an isolated-agent worker may claim and run this batch task (`SRQ-TKB-027`). */
  requiresIsolation?: boolean
  /** When the task may run - only quotapus writes it. */
  roomPlan?: RoomPlan
  /** The weekly share left when the task was claimed. */
  shareLeftAtClaim?: ShareLeftReading
  /** The weekly share left when the task was closed. */
  shareLeftAtClose?: ShareLeftReading
  /** What the task used of the week: the share left at the claim minus the share left at the close. */
  measuredUse?: ShareLeftReading
}

/** Explicit developer hold excluding a task from autonomous start, batch marking, and landing. */
export interface TaskVeto {
  at: string
  reason?: string
  by?: string
}

export interface Task extends TaskRequirementContext {
  supersededAttempts?: import("./task-revision.js").SupersededAttempt[]
  delivery?: import("./task-delivery.js").TaskDelivery
  /** Explicit developer veto hold when recorded (`SRQ-RAT-200`, `SRQ-RAT-201`). */
  veto?: TaskVeto
  id: string // e.g. "task:2026-12-08T22-41-07-118Z-add-a-check"
  schemaVersion: number // 1
  type: "task"
  title: string // concise headline (<= 65 chars recommended)
  status: TaskStatus
  /** Reqcoon project id (e.g. "rattorney", "reqcoon", "simon_ide", "board"). */
  project: string
  requirements?: RequirementRefs[]
  /** Optional grouping label for multi-step chains (e.g. "reqcoon-reqoncile"). */
  chain?: string
  /** Optional cross-cutting grouping tags (e.g. ["area:ui", "release-blocker"]). */
  tags?: string[]
  /** Predecessor task IDs that must be `resolved` before this task is ready. */
  blockedBy: string[]
  /** Tasks that must not be worked on at the same time as this one, in no order. Both tasks carry the relation. */
  conflictsWith?: string[]
  /** The hold of the session that opened the task. It stands beside the claim and changes no status. */
  reservation?: TaskReservation
  /** Active or last claim with lease + fencing attempt counter. */
  claim?: TaskClaim
  /** The batch marking: the task is work that quotapus runs. */
  batch?: TaskBatch
  /** Ordered focus steps that govern the session focus while this task is worked. */
  taskFocus?: readonly TaskFocusStep[]
  /** Optional wake-up trigger on a waiting (`backlog` or `blocked`) task (`SRQ-RAT-196`). */
  wakeUp?: import("./task-wakeup.js").TaskWakeUp
  /** Optional structured handoff for an unfinished task (`SRQ-RAT-210`, `SRQ-RAT-211`). */
  handoff?: TaskHandoff
  /** Structured "done when" checks (addressed by 1-based index or exact check text; NO synthetic id). */
  verification: TaskVerificationItem[]
  /** Free-form append-only notes (problems hit, important info, handoff context; NO sessionId). */
  notes: TaskNote[]
  /** The append-only history of the task: the earlier versions, oldest first. */
  versions?: TaskVersion[]
  /** First-class git state updated by claim/commit. */
  worktree?: string
  branch?: string
  commits: string[]
  /** Back-links to rattorney request IDs that advanced this task. */
  requestIds: string[]
  /** Full Markdown plan / context. */
  body: string
  createdAt: string
  updatedAt: string
  closedAt?: string
  resolution?: TaskResolution
}

/**
 * The fields a caller may change through `updateTask` - the claim and the checklist are not among them.
 */
export interface TaskPatch extends TaskRequirementContext {
  delivery?: Task["delivery"]
  title?: string
  status?: TaskStatus
  body?: string
  /** The chain of the task. `null` clears it - an empty text is refused, so that clearing has one way. */
  chain?: string | null
  /** Full replacement tag list (`[]` clears tags). Mutually exclusive with `addTags`/`removeTags`. */
  tags?: readonly unknown[]
  /** Tags to add incrementally to the task. */
  addTags?: readonly unknown[]
  /** Tags to remove incrementally from the task. */
  removeTags?: readonly unknown[]
  blockedBy?: string[]
  conflictsWith?: string[]
  project?: string
  requirements?: RequirementRefs[]
  worktree?: string
  branch?: string
  commits?: string[]
  requestIds?: string[]
  /** The marking of the task as batch work: the model and the room estimate; `null` clears it. */
  batch?: BatchMarking | null
  /** Ordered focus steps that govern the session focus while this task is worked. */
  taskFocus?: readonly TaskFocusStepInput[]
  /** Wake-up trigger on a waiting task; `null` clears it. */
  wakeUp?: import("./task-wakeup.js").TaskWakeUp | null
  /** Structured handoff on an unfinished task; `null` clears it (`SRQ-RAT-210`). */
  handoff?: TaskHandoffInput | null
}

/** The change of the requirement context of a task. */
export function applyRequirementContext(next: Task, patch: TaskRequirementContext): void {
  if (patch.requirementContext !== undefined) next.requirementContext = patch.requirementContext
  if (patch.requirementContextHistory !== undefined) {
    next.requirementContextHistory = [...patch.requirementContextHistory]
  }
}

/** A problem under investigation - deliberately minimal for v1. */
export interface Incident {
  id: string // e.g. "inc:2026-11-27-cold-build-oom"
  schemaVersion: number // 1
  type: "incident"
  title: string
  severity: IncidentSeverity
  status: IncidentStatus
  /** Reqcoon project id (e.g. "board", "simon_ide", "rattorney"). */
  project: string
  /** Optional cross-cutting grouping tags. */
  tags?: string[]
  requirements?: RequirementRefs[]
  evidence?: string
  rootCause?: string
  remediationTaskIds: string[]
  requestIds: string[]
  commits: string[]
  createdAt: string
  updatedAt: string
  resolvedAt?: string
}

/** Whether a claim still holds a valid, unexpired lease. */
export function isClaimActive(claim: TaskClaim | undefined, nowMs: number): boolean {
  if (!claim) return false
  const expiry = Date.parse(claim.leaseExpiresAt)
  return !Number.isNaN(expiry) && expiry > nowMs
}

/** Whether a reservation still holds its task. */
export function isReservationActive(
  reservation: TaskReservation | undefined,
  nowMs: number,
): reservation is TaskReservation {
  return reservation !== undefined && Date.parse(reservation.expiresAt) > nowMs
}

function dateStamp(date: Date | string): string {
  if (typeof date === "string") return date.trim()
  return date.toISOString().slice(0, 10)
}

function slugify(slug: string): string {
  return slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/** The moment of a creation as a part of an id: UTC to the millisecond, `:` and `.` as dashes. */
function momentStamp(moment: Date): string {
  return moment.toISOString().replace(/[:.]/g, "-")
}

/** Build the id of a task: `task:<moment>-<slug>`. */
export function makeTaskId(moment: Date, slug: string): string {
  return `task:${momentStamp(moment)}-${slugify(slug)}`
}

/** Build the id of an incident: `inc:<date>-<slug>`. */
export function makeIncidentId(date: Date | string, slug: string): string {
  return `inc:${dateStamp(date)}-${slugify(slug)}`
}
