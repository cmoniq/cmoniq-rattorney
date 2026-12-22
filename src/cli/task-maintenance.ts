import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { relative } from "node:path"
import { gitEnvironment } from "../core/git-environment.js"
import {
  MAINTENANCE_CHAIN,
  activeProjectReasonsOf,
  buildMaintenanceTaskInput,
  evaluateMaintenanceEligibility,
  lastMaintenancePassAt,
  openMaintenanceTasksOf,
  type MaintenanceFacts,
  type MaintenanceTaskInput,
} from "../core/project-maintenance.js"
import { findWorkspaceRoot, listRequirementProjects } from "../core/requirement-projects.js"
import { planReleasesOf, type ReleaseReport } from "../core/release-tasks.js"
import { readServedModels, servedModelsOfQuotapus } from "../core/quotapus-models.js"
import { checkBatchModel, readBatchMarking } from "../core/work-batch.js"
import type { WorkEngine } from "../core/work-engine.js"
import { summarizeTask, type TaskSummary } from "../core/work-summary.js"
import { UNFINISHED_STATUSES, type Task } from "../core/work-model.js"
import type { Store } from "../store/types.js"
import { boolFlag, strFlag } from "./args.js"
import { reportBatchWarning } from "./task-batch.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { failedRefusal, usageRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

/**
 * The command that plans the opportunistic maintenance of the projects of a workspace.
 *
 * The command reads the projects of the workspace, the tasks and the records of the store,
 * and the commits of the checkout of every project. It writes nothing unless `--create`
 * names the writing: a dry run is the default, because a plan that nobody asked for is
 * cheaper to read than to undo.
 */

/** The model that runs a maintenance task by default - the model quotapus serves. */
export const DEFAULT_MAINTENANCE_MODEL = "minimax-m3.1-flash"

/** The share of the weekly window a maintenance task uses by default. */
export const DEFAULT_ROOM_ESTIMATE = 0.05

/** The number of the commits of a project that the plan names. */
const NAMED_COMMITS = 10

/** The call of the command - the refusal names it. */
const USAGE = "rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>]"

/** The services of the command. */
export interface MaintenanceCommandDeps {
  /** The engine that holds the rules of the tasks. */
  engine: WorkEngine
  /** The store the tasks and the records live in. */
  store: Store
}

/** The report of one project of the workspace. */
interface ProjectReport {
  readonly project: string
  readonly root?: string
  readonly eligible: boolean
  readonly refusal?: string
  readonly reason: string
  readonly commitsSince: number
  readonly lastPassAt?: string
  readonly openMaintenanceTasks: number
  readonly active: boolean
  readonly activeReason?: string
}

/** The plan of the maintenance tasks, as the output names it. */
interface MaintenancePlan {
  readonly mode: "dry-run" | "created"
  readonly workspace: string
  readonly projects: readonly ProjectReport[]
  readonly planned: readonly MaintenanceTaskInput[]
  readonly created: readonly TaskSummary[]
  readonly releases: ReleaseReport
}

/**
 * Run the `task maintenance` command.
 *
 * @param flags the flags of the command.
 * @param deps the services of the command.
 */
export async function runMaintenanceCommand(
  flags: Record<string, string | boolean>,
  deps: MaintenanceCommandDeps,
): Promise<number> {
  const model = strFlag(flags, "model") ?? DEFAULT_MAINTENANCE_MODEL
  const roomEstimate = readRoomEstimate(flags)
  if (roomEstimate === undefined) {
    reportRefusal(usageRefusal("task maintenance", USAGE), TASK_REFUSED)
    return 2
  }
  const marking = readBatchMarking(model, roomEstimate)
  if (!marking.ok) {
    reportRefusal(failedRefusal("reading the batch marking of the maintenance tasks", marking.detail), TASK_REFUSED)
    return 1
  }
  // The model of the maintenance tasks is checked like every other batch marking: quotapus
  // answers first, the registry of the tools is the fallback (SRQ-RAT-158).
  const check = await checkBatchModel(
    marking.marking.model,
    () => readServedModels(),
    () => servedModelsOfQuotapus(),
  )
  if (check.warning) reportBatchWarning(check.warning)
  if (!check.ok) {
    reportRefusal(failedRefusal("checking the model of the maintenance tasks", check.detail), TASK_REFUSED)
    return 1
  }
  const limit = readLimit(flags)
  if (limit === undefined) {
    reportRefusal(usageRefusal("task maintenance", USAGE), TASK_REFUSED)
    return 2
  }

  const workspace = findWorkspaceRoot(process.cwd())
  if (!workspace) {
    reportRefusal(
      failedRefusal(
        "reading the projects of the workspace",
        "The working directory is not inside a workspace that registers the projects of reqcoon.",
      ),
      TASK_REFUSED,
    )
    return 1
  }

  const registered = listRequirementProjects(workspace)
  const wanted = strFlag(flags, "project")
  const selected = wanted ? registered.filter((project) => project.id === wanted) : registered
  if (wanted && selected.length === 0) {
    reportRefusal(
      failedRefusal("reading the projects of the workspace", `The project ${wanted} is no project of this workspace.`),
      TASK_REFUSED,
    )
    return 1
  }

  const [unfinishedTasks, resolvedMaintenanceTasks] = await Promise.all([
    deps.engine.listTasks({ statuses: UNFINISHED_STATUSES }),
    deps.engine.listTasks({ chain: MAINTENANCE_CHAIN, status: "resolved" }),
  ])
  const tasks = [...unfinishedTasks, ...resolvedMaintenanceTasks]
  const messages = await deps.store.listAllMessages({ openOnly: true })
  const activeReasons = activeProjectReasonsOf(tasks, messages, Date.now())
  const changes = new Map<string, { count: number; subjects: string[] }>()

  const workspaceRepoRoot = runGit(workspace, ["rev-parse", "--show-toplevel"])
  const resolvedWorkspaceRepoRoot = workspaceRepoRoot ? realPath(workspaceRepoRoot) : undefined

  const facts: MaintenanceFacts[] = selected.map((project) => {
    const lastPassAt = lastMaintenancePassAt(tasks, project.id)
    const checkout = project.root ? readCheckout(project.root) : undefined
    const externalRepo =
      checkout !== undefined &&
      resolvedWorkspaceRepoRoot !== undefined &&
      realPath(checkout.repoRoot) !== resolvedWorkspaceRepoRoot
    const commits =
      checkout && !externalRepo ? readCommits(checkout, lastPassAt) : { count: 0, subjects: [] as string[] }
    changes.set(project.id, commits)
    const activeReason = activeReasons.get(project.id)
    return {
      project: project.id,
      ...(project.root ? { root: project.root } : {}),
      checkout: checkout !== undefined,
      ...(externalRepo ? { externalRepo: true } : {}),
      commitsSince: commits.count,
      ...(lastPassAt ? { lastPassAt } : {}),
      openMaintenanceTasks: openMaintenanceTasksOf(tasks, project.id),
      active: activeReason !== undefined,
      ...(activeReason ? { activeReason } : {}),
    }
  })

  const verdicts = evaluateMaintenanceEligibility(facts)
  const eligible = verdicts.filter((verdict) => verdict.eligible).slice(0, limit)
  const planned = eligible.map((verdict) => {
    const fact = facts.find((entry) => entry.project === verdict.project)
    return buildMaintenanceTaskInput({
      project: verdict.project,
      ...(fact?.root ? { root: relative(workspace, fact.root) } : {}),
      commitsSince: verdict.commitsSince,
      commits: changes.get(verdict.project)?.subjects ?? [],
      ...(verdict.lastPassAt ? { lastPassAt: verdict.lastPassAt } : {}),
      model: marking.marking.model,
      roomEstimate: marking.marking.roomEstimate,
    })
  })

  // The release status of the workspace: the tasks that wait for a release. The command that
  // answers is named by the repository itself, so rattorney never learns what a tool is
  // (SRQ-RAT-183).
  const releases = planReleasesOf(
    workspace,
    registered.map((project) => project.id),
    tasks,
  )
  if (!releases.ok) {
    reportRefusal(
      failedRefusal("reading the release status of the workspace", releases.refusal),
      TASK_REFUSED,
    )
    return 1
  }
  const releasePlanned = releases.planned

  const created: TaskSummary[] = []
  const releaseCreated: { tool: string; id: string }[] = []
  if (boolFlag(flags, "create")) {
    for (const plan of planned) {
      const res = await deps.engine.createTask({
        project: plan.project,
        title: plan.title,
        body: plan.body,
        chain: plan.chain,
        verification: [{ check: plan.check }],
        batch: marking.marking,
        taskFocus: [
          { label: "Explore", profile: "explore" },
          { label: "Maintain", profile: "batch-implement" },
          { label: "Verify", profile: "verify-and-test" },
        ],
      })
      if (!res.ok || !res.value) {
        reportRefusal(
          failedRefusal("creating the maintenance task", res.detail ?? "The store did not accept the task."),
          TASK_REFUSED,
        )
        return 1
      }
      created.push(summarizeTask(res.value))
    }
    // The release tasks wait for the developer, not for a batch slot: the limit of the
    // maintenance passes does not hold them back.
    for (const plan of releasePlanned) {
      const res = await deps.engine.createTask({
        project: plan.project,
        title: plan.title,
        body: plan.body,
        verification: [{ check: plan.check }],
      })
      if (!res.ok || !res.value) {
        reportRefusal(
          failedRefusal("creating the release task", res.detail ?? "The store did not accept the task."),
          TASK_REFUSED,
        )
        return 1
      }
      releaseCreated.push({ tool: plan.tool, id: res.value.id })
    }
  }

  const payload: MaintenancePlan = {
    mode: boolFlag(flags, "create") ? "created" : "dry-run",
    workspace,
    projects: verdicts.map((verdict) => {
      const fact = facts.find((entry) => entry.project === verdict.project)
      return {
        project: verdict.project,
        ...(fact?.root ? { root: relative(workspace, fact.root) } : {}),
        eligible: verdict.eligible,
        ...(verdict.refusal ? { refusal: verdict.refusal } : {}),
        reason: verdict.reason,
        commitsSince: verdict.commitsSince,
        ...(verdict.lastPassAt ? { lastPassAt: verdict.lastPassAt } : {}),
        openMaintenanceTasks: fact?.openMaintenanceTasks ?? 0,
        active: fact?.active ?? false,
        ...(fact?.activeReason ? { activeReason: fact.activeReason } : {}),
      }
    }),
    planned,
    created,
    releases: {
      ...(releases.command !== undefined ? { command: releases.command } : {}),
      tools: releases.tools,
      planned: releasePlanned.map((plan) => ({ tool: plan.tool, title: plan.title })),
      created: releaseCreated,
    },
  }
  printResult(JSON.stringify(payload, null, 2))
  return 0
}

/** The room estimate of the command, or undefined when the flag does not name a number. */
function readRoomEstimate(flags: Record<string, string | boolean>): number | undefined {
  const raw = strFlag(flags, "room-estimate")
  if (raw === undefined) return DEFAULT_ROOM_ESTIMATE
  const value = Number(raw)
  if (!Number.isFinite(value)) return undefined
  return value
}

/** The number of projects the plan may hold, or undefined when the flag does not name a number. */
function readLimit(flags: Record<string, string | boolean>): number | undefined {
  const raw = strFlag(flags, "limit")
  if (raw === undefined) return Number.POSITIVE_INFINITY
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) return undefined
  return value
}

/** The last closed maintenance pass of a project - the moment its commits are counted from. */
/** The checkout of a project: the repository that holds it and the path of the project inside it. */
interface Checkout {
  /** The root of the repository that holds the project. */
  readonly repoRoot: string
  /** The path of the project inside the repository - empty when the project is the repository. */
  readonly path: string
}

/** The checkout of a project, or undefined when its root is no checkout of git. */
function readCheckout(root: string): Checkout | undefined {
  const top = runGit(root, ["rev-parse", "--show-toplevel"])
  if (!top) return undefined
  // Git names the root of the repository as the path without the links that lead to it, so
  // the path of the project inside the repository is only the right one when both of them
  // are read the same way.
  const inside = relative(top, realPath(root))
  return { repoRoot: top, path: inside === "" ? "" : inside }
}

/** The path of a directory without the links that lead to it - the path git names. */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The commits of a project since a moment - their number and their subjects.
 *
 * Git names the moment of a commit with the second and reads `--since` with the second as
 * its finest grain, so a commit of the same second as the pass would count as a change that
 * came after it. The moments are therefore compared here: a commit counts when it is newer
 * than the pass, and git only narrows the history down to the seconds around the pass.
 */
function readCommits(checkout: Checkout, since: string | undefined): { count: number; subjects: string[] } {
  if (!since) {
    const count = Number(runGit(checkout.repoRoot, countArgs(checkout)) ?? "0")
    const subjects = (runGit(checkout.repoRoot, subjectArgs(checkout, undefined)) ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
    return { count: Number.isFinite(count) ? count : 0, subjects }
  }
  const sinceMs = Date.parse(since)
  const margin = new Date(sinceMs - 2000).toISOString()
  const out = runGit(checkout.repoRoot, subjectArgs(checkout, margin)) ?? ""
  const commits = out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [date, ...rest] = line.split("\t")
      return { at: Date.parse(date), subject: rest.join("\t") }
    })
    .filter((commit) => Number.isFinite(commit.at) && commit.at > sinceMs)
  return {
    count: commits.length,
    subjects: commits.slice(0, NAMED_COMMITS).map((commit) => commit.subject),
  }
}

/** The arguments that count the commits of a project - every commit of its history. */
function countArgs(checkout: Checkout): string[] {
  const args = ["rev-list", "--count", "HEAD"]
  if (checkout.path) args.push("--", checkout.path)
  return args
}

/** The arguments that name the commits of a project with the moment they were made. */
function subjectArgs(checkout: Checkout, since: string | undefined): string[] {
  const args = ["log", "--format=%cI%x09%s"]
  if (since) args.push(`--since=${since}`)
  else args.push(`--max-count=${NAMED_COMMITS}`)
  if (checkout.path) args.push("--", checkout.path)
  return args
}

/** Run a git command in a directory and return its output - empty when git refuses. */
function runGit(cwd: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return undefined
  }
}
