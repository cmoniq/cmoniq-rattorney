import type { RequirementContext, RequirementRefs } from "./model.js"
import { roomPlanIncludesNow, type RoomPlan } from "./room-plan.js"
import type { ShareLeftReading } from "./quotapus-limits.js"
import type { TaskRequirementContext } from "./requirement-context.js"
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

/** Every valid task status, in lifecycle order. */
export const ALL_TASK_STATUSES: readonly TaskStatus[] = [
  "backlog",
  "open",
  "ongoing",
  "blocked",
  "resolved",
  "dropped",
  "declined",
  "superseded",
]

/**
 * The statuses of a task whose work is not done.
 *
 * A task in one of them waits for its work: a second task of the same work would do the
 * work of the first one twice.
 */
export const UNFINISHED_STATUSES: readonly TaskStatus[] = ["backlog", "open", "ongoing", "blocked"]

/** The terminal statuses of a task - set only through `closeTask`. */
export const TERMINAL_STATUSES: readonly TaskStatus[] = [
  "resolved",
  "dropped",
  "declined",
  "superseded",
]

/** Every valid close resolution. */
export const TASK_RESOLUTIONS: readonly TaskResolution[] = [
  "completed",
  "dropped",
  "declined",
  "superseded",
]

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
export type TaskNoteKind = "handoff" | "problem" | "info"
export type IncidentSeverity = "low" | "medium" | "high" | "critical"
export type IncidentStatus = "open" | "investigating" | "mitigated" | "resolved"

/** One ordered focus step of a task (1-based position is array index + 1). */
export interface TaskFocusStep {
  readonly label: string
  readonly profile?: string
  readonly abilities?: readonly string[]
  /** Resolved union of profile abilities + inline abilities at write/activation time. */
  readonly resolvedAbilities: readonly string[]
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
  readonly profile?: string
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
  blockedBy: string[]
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
 * The history of a task: its earlier versions in the order of the changes, and the
 * state it has now.
 *
 * `current` carries the time of the last change as its own `at`, so that the entries
 * read as a timeline: a version held the task from the change before it until its own
 * `at`, and `current` holds it from the last change until the next one.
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
  /** Monotonically incremented on every claim/re-claim; acts as a fencing token. */
  attempt: number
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
  /** When the task may run - only quotapus writes it. */
  roomPlan?: RoomPlan
  /** The weekly share left when the task was claimed. */
  shareLeftAtClaim?: ShareLeftReading
  /** The weekly share left when the task was closed. */
  shareLeftAtClose?: ShareLeftReading
  /** What the task used of the week: the share left at the claim minus the share left at the close. */
  measuredUse?: ShareLeftReading
}

export interface Task extends TaskRequirementContext {
  supersededAttempts?: import("./task-revision.js").SupersededAttempt[]
  delivery?: import("./task-delivery.js").TaskDelivery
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
  /** Predecessor task IDs that must be `resolved` before this task is ready. */
  blockedBy: string[]
  /** Active or last claim with lease + fencing attempt counter. */
  claim?: TaskClaim
  /** The batch marking: the task is work that quotapus runs. */
  batch?: TaskBatch
  /** Ordered focus steps that govern the session focus while this task is worked. */
  taskFocus?: readonly TaskFocusStep[]
  /** Optional wake-up trigger on a waiting (`backlog` or `blocked`) task (`SRQ-RAT-196`). */
  wakeUp?: import("./task-wakeup.js").TaskWakeUp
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
  blockedBy?: string[]
  project?: string
  requirements?: RequirementRefs[]
  worktree?: string
  branch?: string
  commits?: string[]
  requestIds?: string[]
  /** The marking of the task as batch work: the model and the room estimate. */
  batch?: BatchMarking
  /** Ordered focus steps that govern the session focus while this task is worked. */
  taskFocus?: readonly TaskFocusStepInput[]
  /** Wake-up trigger on a waiting task; `null` clears it. */
  wakeUp?: import("./task-wakeup.js").TaskWakeUp | null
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

/**
 * Whether a claim still holds its lease.
 *
 * A claim without a parsable expiry is treated as expired: an unreadable lease must not
 * keep a task locked forever.
 */
export function isClaimActive(claim: TaskClaim | undefined, nowMs: number): boolean {
  if (!claim) return false
  const expiry = Date.parse(claim.leaseExpiresAt)
  if (Number.isNaN(expiry)) return false
  return expiry > nowMs
}

/**
 * Whether a task can be worked on right now.
 *
 * A task is ready when it is `open` (or `ongoing` with a lease that ran out), holds no
 * active lease, and every predecessor of its `blockedBy` list is `resolved`.
 *
 * A batch task is ready only while the room plan of quotapus holds the current 5-hour
 * window (SRQ-RAT-145): quotapus decides when a batch task runs, so a batch task without
 * a plan - or with a plan that does not hold now - is not ready. A plan that says the
 * model left the configuration says the same: quotapus has no room for that task, so the
 * task waits. A runner that works without
 * quotapus asks with `ignoreRoomPlan`, and then the room plan does not count (SRQ-RAT-157).
 *
 * @param dependencies the stored tasks of the repository, keyed by id - a predecessor that
 *   is missing from the map keeps the task out of the ready list.
 */
export function isTaskReady(
  task: Task,
  dependencies: ReadonlyMap<string, Task>,
  nowMs: number = Date.now(),
  options: { readonly ignoreRoomPlan?: boolean } = {},
): boolean {
  if (isClaimActive(task.claim, nowMs)) return false
  if (task.status !== "open" && task.status !== "ongoing") return false
  if (task.batch && !options.ignoreRoomPlan && !roomPlanIncludesNow(task.batch.roomPlan, nowMs)) return false
  return task.blockedBy.every((id) => dependencies.get(id)?.status === "resolved")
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

/**
 * Build the id of a task: `task:<moment>-<slug>`, e.g. `task:2026-12-08T22-41-07-118Z-add-a-check`.
 *
 * The moment of the creation to the millisecond keeps two tasks of the same title apart; a day
 * alone gave two tasks of one title on one day the same id.
 */
export function makeTaskId(moment: Date, slug: string): string {
  return `task:${momentStamp(moment)}-${slugify(slug)}`
}

/** Build the id of an incident: `inc:<date>-<slug>`. */
export function makeIncidentId(date: Date | string, slug: string): string {
  return `inc:${dateStamp(date)}-${slugify(slug)}`
}
