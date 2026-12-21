import { readReleaseStatusOf } from "./release-command.js"
import { UNFINISHED_STATUSES, type Task } from "./work-model.js"
import type { ReleaseStatus } from "./release-status.js"

/**
 * The tasks of a release that waits.
 *
 * The command of the release status names the tasks; rattorney creates them in the project
 * that the repository names, and never a second one while an open task of that project
 * carries the title (SRQ-RAT-183).
 */

/** The task of a release that waits: the task the command of the status names. */
export interface ReleaseTaskPlan {
  /** The id of the project the task belongs to. */
  readonly project: string
  /** The name of the tool that waits for its release. */
  readonly tool: string
  /** The title of the task. */
  readonly title: string
  /** The body of the task. */
  readonly body: string
  /** The done-when check of the task. */
  readonly check: string
}

/** The report of the releases of a workspace: the tools that wait for a release. */
export interface ReleaseReport {
  /** The command that answered with the status of the releases. */
  readonly command?: string
  /** The tools that carry unreleased changes. */
  readonly tools: readonly { tool: string; summary: string; due: boolean }[]
  /** The tasks of the releases that wait to be created. */
  readonly planned: readonly { tool: string; title: string }[]
  /** The tasks of the releases that were created. */
  readonly created: readonly { tool: string; id: string }[]
}

/**
 * The release tasks of a workspace: the tasks that the command of the status names.
 *
 * A tool that waits for a release and whose project holds no open task of that title gets a
 * task: a second task would ask the developer for the same release twice.
 *
 * @param status the answer of the command of the release status.
 * @param project the id of the project the tasks belong to.
 * @param tasks the tasks of the workspace.
 */
export function planReleaseTasks(
  status: ReleaseStatus,
  project: string,
  tasks: readonly Task[],
): ReleaseTaskPlan[] {
  const planned: ReleaseTaskPlan[] = []
  for (const entry of status.tools) {
    if (!entry.task) continue
    if (holdsOpenTask(tasks, project, entry.task.title)) continue
    planned.push({
      project,
      tool: entry.tool,
      title: entry.task.title,
      body: entry.task.body,
      check: entry.task.check,
    })
  }
  return planned
}

/**
 * The release tasks of a workspace: the plan of the tasks that the command of the status names.
 *
 * The command that answers is named by the repository itself, so rattorney never learns what
 * a tool is. A command that fails, an answer that does not parse and a project that the
 * workspace does not hold are refusals: the plan is not a plan when the answer is unknown.
 *
 * @param workspace the root of the workspace.
 * @param projectIds the ids of the projects of the workspace.
 * @param tasks the tasks of the workspace.
 * @returns the plan of the release tasks, or the refusal that stopped it.
 */
export function planReleasesOf(
  workspace: string,
  projectIds: readonly string[],
  tasks: readonly Task[],
):
  | { ok: true; command?: string; tools: readonly { tool: string; summary: string; due: boolean }[]; planned: ReleaseTaskPlan[] }
  | { ok: false; refusal: string } {
  const answer = readReleaseStatusOf(workspace)
  if (!answer.ok) return { ok: false, refusal: answer.refusal }
  const owner = answer.config?.project
  if (owner !== undefined && !projectIds.includes(owner)) {
    return {
      ok: false,
      refusal: `The project ${owner} of the release tasks is not a project of the workspace ${workspace}.`,
    }
  }
  const status = answer.status
  return {
    ok: true,
    ...(answer.config ? { command: answer.config.command } : {}),
    tools: (status?.tools ?? []).map((entry) => ({
      tool: entry.tool,
      summary: entry.summary,
      due: entry.task !== undefined,
    })),
    planned: status && owner ? planReleaseTasks(status, owner, tasks) : [],
  }
}

/**
 * Whether the project already holds an open task with that title.
 *
 * A task that waits holds the work: a second task of the same title would ask the developer
 * for the same release twice.
 *
 * @param tasks the tasks of the workspace.
 * @param project the id of the project the task belongs to.
 * @param title the title of the task.
 * @returns whether an open task of the project carries the title.
 */
export function holdsOpenTask(tasks: readonly Task[], project: string, title: string): boolean {
  return tasks.some(
    (task) =>
      task.project === project && task.title === title && UNFINISHED_STATUSES.includes(task.status),
  )
}
