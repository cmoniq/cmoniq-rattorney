import { MAINTENANCE_CHAIN } from "./maintenance-task-input.js"
import { isRequestInProgress, type MessageRecord } from "./model.js"
import { deriveShortTaskId } from "./task-short-id.js"
import { isClaimActive, type Task, UNFINISHED_STATUSES } from "./work-model.js"

export {
  MAINTENANCE_CHAIN,
  buildMaintenanceTaskInput,
  type MaintenanceTaskInput,
  type MaintenanceTaskInputArgs,
} from "./maintenance-task-input.js"

/**
 * The opportunistic maintenance of the projects of a workspace.
 *
 * A project that nobody works on and that has changed since its last maintenance pass
 * drifts: the drift is only found when somebody looks for it. The maintenance pass is
 * planned here, so that the command line, a tool and a test decide alike.
 *
 * The module is pure. It reads the facts it is given and it writes no record, reads no git
 * and asks no store: the tasks and the records come from the caller, the commits come from
 * the checkout of the caller. A rule that can be tested without a repository and without a
 * store is a rule that is proved.
 */

/** Default cooldown in hours after a closed maintenance pass before re-queuing a project. */
export const DEFAULT_MAINTENANCE_COOLDOWN_HOURS = 24

/** Default minimum number of qualifying code/test/config commits since the last pass. */
export const DEFAULT_MIN_MAINTENANCE_COMMITS = 1

/** Policy parameters governing maintenance eligibility evaluation (SRQ-RAT-159). */
export interface MaintenancePolicyOptions {
  /** Reference epoch milliseconds for cooldown calculation; defaults to `Date.now()`. */
  readonly nowMs?: number
  /** Hours after the last closed maintenance pass before a project is eligible again (`0` disables). */
  readonly cooldownHours?: number
  /** Minimum qualifying code/test/config commits since the last pass required for eligibility. */
  readonly minCommits?: number
}

/**
 * The maintenance passes of a project - the tasks of its maintenance chain.
 *
 * @param tasks the tasks of the workspace.
 * @param project the id of the project.
 */
export function maintenancePassesOf(tasks: readonly Task[], project: string): Task[] {
  return tasks.filter((task) => task.project === project && task.chain === MAINTENANCE_CHAIN)
}

/**
 * The moment of the last closed maintenance pass of a project.
 *
 * The moment of the pass is the moment the task was closed - the pass ends when its task
 * ends. A project that was never maintained has no such moment.
 *
 * @param tasks the tasks of the workspace.
 * @param project the id of the project.
 */
export function lastMaintenancePassAt(tasks: readonly Task[], project: string): string | undefined {
  let latest: string | undefined
  for (const pass of maintenancePassesOf(tasks, project)) {
    if (pass.status !== "resolved") continue
    const at = pass.closedAt ?? pass.updatedAt
    if (latest === undefined || at > latest) latest = at
  }
  return latest
}

/**
 * The number of the maintenance tasks of a project that are not closed.
 *
 * A pass that is open holds the project: a second pass would do the work of the first one
 * twice.
 *
 * @param tasks the tasks of the workspace.
 * @param project the id of the project.
 */
export function openMaintenanceTasksOf(tasks: readonly Task[], project: string): number {
  return maintenancePassesOf(tasks, project).filter((task) => UNFINISHED_STATUSES.includes(task.status)).length
}

/**
 * How long an open request without newer updates still counts as active work on its project.
 *
 * Requests stay open in the ledger until explicitly concluded, so an abandoned or quota-exhausted
 * session would otherwise hold its project active forever. Beyond this window an untouched open
 * request is dormant for scheduling purposes while remaining open in the audit ledger.
 */
export const DEFAULT_REQUEST_ACTIVITY_WINDOW_MS = 4 * 60 * 60 * 1000

/** The tasks that can hold a project (open or ongoing), by their full and by their short id - a request may name either. */
export function holdingTasksById(tasks: readonly Task[]): ReadonlyMap<string, Task> {
  const byId = new Map<string, Task>()
  for (const task of tasks) {
    if (task.status !== "open" && task.status !== "ongoing") continue
    byId.set(task.id, task)
    byId.set(deriveShortTaskId(task.id), task)
  }
  return byId
}

/** Whether the message was updated recently enough for its open requests to count as active work. */
export function isRecentlyActive(
  message: MessageRecord,
  nowMs: number,
  requestActivityWindowMs: number = DEFAULT_REQUEST_ACTIVITY_WINDOW_MS,
): boolean {
  const lastActivityMs = Date.parse(message.updatedAt ?? message.received ?? "")
  return Number.isFinite(lastActivityMs) && nowMs - lastActivityMs <= requestActivityWindowMs
}

/**
 * The projects that are worked on right now.
 *
 * A project is worked on when a session holds one of its open/ongoing tasks with a lease that
 * has not run out, or when a recently active open request of a session names one of its
 * open/ongoing tasks. The second way matters: the session may have released the task and still
 * work on the project - the request is the work that is still in flight, as long as its message
 * was updated within `requestActivityWindowMs`.
 *
 * The claim of a closed task says nothing: the work is done. The lease is what counts, and
 * a lease that ran out is no lease - the session that held it is gone. Likewise, an open
 * request on a closed/declined task or one untouched past the activity window holds nobody.
 *
 * @param tasks the tasks of the workspace.
 * @param openMessages the records that may carry an open request of a session.
 * @param nowMs the moment the leases and activity window are read at.
 * @param requestActivityWindowMs max age of a message's last update to count as active work.
 */
export function activeProjectReasonsOf(
  tasks: readonly Task[],
  openMessages: readonly MessageRecord[],
  nowMs: number,
  requestActivityWindowMs: number = DEFAULT_REQUEST_ACTIVITY_WINDOW_MS,
): Map<string, string> {
  const byId = holdingTasksById(tasks)
  const active = new Map<string, string>()
  for (const task of tasks) {
    if (task.status !== "open" && task.status !== "ongoing") continue
    if (!isClaimActive(task.claim, nowMs)) continue
    if (!active.has(task.project)) {
      const holder = task.claim?.sessionId ? ` by ${task.claim.sessionId}` : ""
      active.set(task.project, `claim on ${task.id}${holder}`)
    }
  }
  for (const message of openMessages) {
    if (!isRecentlyActive(message, nowMs, requestActivityWindowMs)) continue
    for (const request of message.requests ?? []) {
      if (!isRequestInProgress(request)) continue
      const taskId = request.reading?.taskId
      if (!taskId) continue
      const task = byId.get(taskId)
      if (!task) continue
      if (!active.has(task.project)) {
        const who = message.session ? ` by ${message.session}` : ""
        active.set(task.project, `open request ${request.id}${who}`)
      }
    }
  }
  return active
}

export function activeProjectsOf(
  tasks: readonly Task[],
  openMessages: readonly MessageRecord[],
  nowMs: number,
  requestActivityWindowMs: number = DEFAULT_REQUEST_ACTIVITY_WINDOW_MS,
): Set<string> {
  return new Set(activeProjectReasonsOf(tasks, openMessages, nowMs, requestActivityWindowMs).keys())
}

/** What is known about one project of the workspace. */
export interface MaintenanceFacts {
  /** The id of the project, as reqcoon registers it. */
  readonly project: string
  /** The root of the project in the workspace - undefined when the manifest names none. */
  readonly root?: string
  /** Whether the root of the project is a checkout of git - a directory without git holds no commits. */
  readonly checkout: boolean
  /** Whether the project's git checkout belongs to a separate repository outside the workspace repository. */
  readonly externalRepo?: boolean
  /** The number of commits of the project since its last closed maintenance pass. */
  readonly commitsSince: number
  /** The moment of the last closed maintenance pass - undefined when the project was never maintained. */
  readonly lastPassAt?: string
  /** The number of the maintenance tasks of the project that are not closed. */
  readonly openMaintenanceTasks: number
  /** Whether the project is worked on right now - the rule of the lock holds it. */
  readonly active: boolean
  /** Short description of the active claim or open request holding the project, when active. */
  readonly activeReason?: string
}

/** Why a project is not eligible for a maintenance pass. */
export type MaintenanceRefusal =
  /** A session works on the project right now. */
  | "active"
  /** The manifest of the project names no root inside the workspace. */
  | "no-root"
  /** The root of the project is no checkout of git. */
  | "no-checkout"
  /** The project lives in a separate git repository outside the workspace repository. */
  | "external-repo"
  /** A maintenance task of the project is still open. */
  | "open-task"
  /** The project has not changed enough since its last maintenance pass. */
  | "no-changes"
  /** The project was maintained within the configured cooldown window. */
  | "cooldown"

/** The verdict of the eligibility about one project. */
export interface MaintenanceVerdict {
  /** The id of the project. */
  readonly project: string
  /** Whether the project gets a maintenance pass. */
  readonly eligible: boolean
  /** Why the project is held back - undefined when it is eligible. */
  readonly refusal?: MaintenanceRefusal
  /** The reason in words - the line a reader of the plan needs. */
  readonly reason: string
  /** The number of commits of the project since its last closed maintenance pass. */
  readonly commitsSince: number
  /** The moment of the last closed maintenance pass - undefined when the project was never maintained. */
  readonly lastPassAt?: string
}

/**
 * The projects that get a maintenance pass, and the ones that do not.
 *
 * A project is eligible when it is idle, when no maintenance task of it is open, and when
 * it has changed since its last maintenance pass. A project that was never maintained
 * counts every commit of its history - there is no pass to count from.
 *
 * The order of the verdicts is the order of the plan: the eligible projects come first,
 * the ones with the most changes before the ones with fewer, and the id breaks a tie. The
 * order is a total one, so a plan that is read twice reads the same way.
 *
 * @param projects the facts of the projects of the workspace.
 */
export function evaluateMaintenanceEligibility(
  projects: readonly MaintenanceFacts[],
  options: MaintenancePolicyOptions = {},
): MaintenanceVerdict[] {
  const nowMs = options.nowMs ?? Date.now()
  const cooldownHours = options.cooldownHours ?? DEFAULT_MAINTENANCE_COOLDOWN_HOURS
  const minCommits = options.minCommits ?? DEFAULT_MIN_MAINTENANCE_COMMITS
  return projects
    .map((project) => judgeMaintenance(project, nowMs, cooldownHours, minCommits))
    .sort((a, b) => compareVerdicts(a, b))
}

/** The verdict about one project. */
function judgeMaintenance(
  project: MaintenanceFacts,
  nowMs: number,
  cooldownHours: number,
  minCommits: number,
): MaintenanceVerdict {
  const base = {
    project: project.project,
    commitsSince: project.commitsSince,
    ...(project.lastPassAt !== undefined ? { lastPassAt: project.lastPassAt } : {}),
  }
  if (project.active) {
    return { ...base, eligible: false, refusal: "active", reason: "the project is worked on right now" }
  }
  if (!project.root) {
    return {
      ...base,
      eligible: false,
      refusal: "no-root",
      reason: "the manifest of the project names no root inside the workspace",
    }
  }
  if (!project.checkout) {
    return {
      ...base,
      eligible: false,
      refusal: "no-checkout",
      reason: "the root of the project is no checkout of git",
    }
  }
  if (project.externalRepo) {
    return {
      ...base,
      eligible: false,
      refusal: "external-repo",
      reason: "the project lives in a separate git repository outside the workspace repository",
    }
  }
  if (project.openMaintenanceTasks > 0) {
    return {
      ...base,
      eligible: false,
      refusal: "open-task",
      reason: "a maintenance task of the project is still open",
    }
  }
  if (project.commitsSince < minCommits) {
    const reason =
      project.commitsSince === 0
        ? project.lastPassAt === undefined
          ? "the project has no qualifying code commit yet"
          : "the project has no qualifying code commit since its last maintenance pass"
        : `the project has ${project.commitsSince} qualifying code commit(s) since its last maintenance pass, fewer than the minimum of ${minCommits}`
    return {
      ...base,
      eligible: false,
      refusal: "no-changes",
      reason,
    }
  }
  if (project.lastPassAt !== undefined && cooldownHours > 0) {
    const lastPassMs = Date.parse(project.lastPassAt)
    const cooldownMs = cooldownHours * 60 * 60 * 1000
    if (Number.isFinite(lastPassMs) && nowMs - lastPassMs < cooldownMs) {
      const nextEligibleAt = new Date(lastPassMs + cooldownMs).toISOString()
      return {
        ...base,
        eligible: false,
        refusal: "cooldown",
        reason: `the project was maintained within the ${cooldownHours}h cooldown (next eligible at ${nextEligibleAt})`,
      }
    }
  }
  return {
    ...base,
    eligible: true,
    reason: "the project is idle and has qualifying code changes since its last maintenance pass",
  }
}

/** The order of the verdicts: eligible first, then the most changed, then the id. */
function compareVerdicts(a: MaintenanceVerdict, b: MaintenanceVerdict): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
  if (a.commitsSince !== b.commitsSince) return b.commitsSince - a.commitsSince
  if (a.project === b.project) return 0
  return a.project < b.project ? -1 : 1
}
