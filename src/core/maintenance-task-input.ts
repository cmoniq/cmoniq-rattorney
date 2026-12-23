/**
 * Task body and metadata builder for opportunistic project maintenance passes (SRQ-RAT-159).
 */

/** The chain that carries the opportunistic maintenance of a project. */
export const MAINTENANCE_CHAIN = "project-maintenance"

/** The longest headline a task carries - the rule of the titles of the workspace. */
const TITLE_LIMIT = 65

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

/** The input of the spec of the maintenance task of one project. */
export interface MaintenanceTaskInputArgs {
  /** The id of the project the task belongs to. */
  readonly project: string
  /** The root of the project in the workspace - the place the pass works in. */
  readonly root?: string
  /** The number of qualifying code commits of the project since its last closed maintenance pass. */
  readonly commitsSince: number
  /** The subjects of the qualifying commits of the project - the changes the pass reads. */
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
 * expected to use, so that quotapus may plan it. The body names the qualifying changes the
 * pass has to read and explicitly states that closing cleanly with zero commits when no real
 * drift is found is a valid outcome.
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
    "Read the changes below and the code they touch, and fix what drifted: real bugs,",
    "code that breaks the conventions of the project, tests that no longer prove what",
    "they claim, or documentation that the changes made wrong.",
    "",
    "If the review finds no real drift, do not invent churn or cosmetic edits just to",
    "produce a diff: record your findings in the Explore step, skip the Maintain step",
    'with the reason "no drift found", verify the existing test suite in the Verify step,',
    "mark the verification check passed with the observed test results, and stop cleanly",
    "with zero commits.",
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
