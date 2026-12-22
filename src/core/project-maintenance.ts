import { isRequestInProgress, type MessageRecord } from "./model.js"
import { isClaimActive, type Task, UNFINISHED_STATUSES } from "./work-model.js"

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

/** The chain that carries the opportunistic maintenance of a project. */
export const MAINTENANCE_CHAIN = "project-maintenance"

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
  const byId = new Map(tasks.map((task) => [task.id, task]))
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
    const lastAt = message.updatedAt ?? message.received ?? ""
    const lastActivityMs = Date.parse(lastAt)
    if (!Number.isFinite(lastActivityMs) || nowMs - lastActivityMs > requestActivityWindowMs) {
      continue
    }
    for (const request of message.requests ?? []) {
      if (!isRequestInProgress(request)) continue
      const taskId = request.reading?.taskId
      if (!taskId) continue
      const task = byId.get(taskId)
      if (!task) continue
      if (task.status !== "open" && task.status !== "ongoing") continue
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
  /** The project has not changed since its last maintenance pass. */
  | "no-changes"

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
): MaintenanceVerdict[] {
  return projects
    .map((project) => judgeMaintenance(project))
    .sort((a, b) => compareVerdicts(a, b))
}

/** The verdict about one project. */
function judgeMaintenance(project: MaintenanceFacts): MaintenanceVerdict {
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
  if (project.commitsSince < 1) {
    return {
      ...base,
      eligible: false,
      refusal: "no-changes",
      reason:
        project.lastPassAt === undefined
          ? "the project has no commit yet"
          : "the project has not changed since its last maintenance pass",
    }
  }
  return {
    ...base,
    eligible: true,
    reason: "the project is idle and has changed since its last maintenance pass",
  }
}

/** The order of the verdicts: eligible first, then the most changed, then the id. */
function compareVerdicts(a: MaintenanceVerdict, b: MaintenanceVerdict): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
  if (a.commitsSince !== b.commitsSince) return b.commitsSince - a.commitsSince
  if (a.project === b.project) return 0
  return a.project < b.project ? -1 : 1
}

/** The spec of the maintenance task of one project. */
export interface MaintenanceTaskInput {
  /** The id of the project the task belongs to. */
  readonly project: string
  /** The headline of the task. */
  readonly title: string
  /** The Markdown of the task. */
  readonly body: string
  /** The chain that groups the maintenance tasks. */
  readonly chain: string
  /** The done-when check of the task. */
  readonly check: string
  /** The model that runs the task - the marking of batch work. */
  readonly model: string
  /** The share of the weekly window the task is expected to use. */
  readonly roomEstimate: number
}

/** The longest headline a task carries - the rule of the titles of the workspace. */
const TITLE_LIMIT = 65

/** The input of the spec of the maintenance task of one project. */
export interface MaintenanceTaskInputArgs {
  /** The id of the project the task belongs to. */
  readonly project: string
  /** The root of the project in the workspace - the place the pass works in. */
  readonly root?: string
  /** The number of commits of the project since its last closed maintenance pass. */
  readonly commitsSince: number
  /** The subjects of the commits of the project - the changes the pass reads. */
  readonly commits?: readonly string[]
  /** The moment of the last closed maintenance pass - undefined when the project was never maintained. */
  readonly lastPassAt?: string
  /** The model that runs the task. */
  readonly model: string
  /** The share of the weekly window the task is expected to use. */
  readonly roomEstimate: number
  /** The chain of the task - the chain of the maintenance by default. */
  readonly chain?: string
}

/**
 * The spec of the maintenance task of one project.
 *
 * The task is batch work: it names the model that runs it and the share of the week it is
 * expected to use, so that quotapus may plan it. The body names the changes the pass has
 * to read - the commits since the last pass - because a pass without the changes to read
 * is a pass that nobody can start.
 *
 * @param input the facts of the project the task is planned for.
 */
export function buildMaintenanceTaskInput(input: MaintenanceTaskInputArgs): MaintenanceTaskInput {
  const chain = input.chain ?? MAINTENANCE_CHAIN
  const title = headline(input.project)
  const commits = input.commits ?? []
  const body = [
    `## The opportunistic maintenance of ${input.project}`,
    "",
    `- project: ${input.project}`,
    ...(input.root ? [`- root: ${input.root}`] : []),
    `- commits since the last pass: ${input.commitsSince}`,
    `- last maintenance pass: ${input.lastPassAt ?? "never"}`,
    `- batch model: ${input.model}`,
    `- room estimate: ${input.roomEstimate}`,
    "",
    "The project is idle: no session works on it and no maintenance task of it is open.",
    "Read the changes below and the code they touch, and fix what drifted: the code that",
    "does not follow the conventions of the project any more, the tests that no longer",
    "prove what they claim, the documentation that the changes made wrong.",
    "",
    "## The changes since the last pass",
    "",
    ...(commits.length > 0 ? commits.map((subject) => `- ${subject}`) : ["- (the commits of the project are not named)"]),
    "",
  ].join("\n")
  return {
    project: input.project,
    title,
    body,
    chain,
    check: `The changes of ${input.project} since its last maintenance pass are reviewed and what drifted is fixed.`,
    model: input.model,
    roomEstimate: input.roomEstimate,
  }
}

/** The headline of the maintenance task of a project - short enough for every title. */
function headline(project: string): string {
  const title = `maintenance: ${project}`
  if (title.length <= TITLE_LIMIT) return title
  return `${title.slice(0, TITLE_LIMIT - 1)}…`
}
