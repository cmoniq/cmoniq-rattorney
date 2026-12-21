import type { PipelineCheck } from "./land-pipeline-config.js"

/**
 * The wait of a landing for the status of the landed commit (SRQ-RAT-166).
 *
 * The wait is bounded: the commit has landed already, and the status of the pipeline is a
 * report of its own. A source that does not answer is never a success - it is unknown, and
 * so is a status that is neither success nor failure and a wait that ends without an
 * answer.
 */

/** What the pipeline of the landed commit did. */
export type PipelineState = "success" | "failure" | "unknown"

/** What a source answered about the status of a commit. */
export interface PipelineAnswer {
  /** The state the source named: `success`, `failure`, `pending`, or another name. */
  readonly state: string
  /** The reason of the failure, when the source names one. */
  readonly reason: string
}

/** What the wait knows about one status of the landed commit. */
export interface PipelineOutcome {
  /** The name of the status: the context of the forge, the argument of the command. */
  readonly context: string
  /** The name of the check in the report of the landing. */
  readonly label: string
  /** What the pipeline did. */
  readonly state: PipelineState
  /** Why the state is what it is; empty for a success. */
  readonly detail: string
  /** How long the wait lasted, in seconds. */
  readonly waitedSeconds: number
}

/** What the wait needs to know. */
export interface PipelineWaitOptions {
  /** The statuses the landing waits for. */
  readonly checks: readonly PipelineCheck[]
  /** The commit that landed. */
  readonly commit: string
  /** The message of the landed commit; a check that names a text is asked only when it carries it. */
  readonly commitMessage: string
  /** How long the landing waits for the status, in seconds. */
  readonly waitSeconds: number
  /** How long the landing waits between two questions, in seconds. */
  readonly pollSeconds: number
  /** Ask the source about one status; no answer when the source does not answer. */
  readonly ask: (check: PipelineCheck) => Promise<PipelineAnswer | undefined>
  /** The wait between two questions; the tests replace it. */
  readonly sleep?: (milliseconds: number) => Promise<void>
}

/** A reason that looks like a key is not shown: a secret has no business in a report. */
function looksLikeSecret(reason: string): boolean {
  return /[A-Za-z0-9_]*(secret|token|password|key)[A-Za-z0-9_]*=/i.test(reason)
}

/** The reason of a failure, safe to show. */
function safeReason(reason: string): string {
  if (reason.trim() === "") return ""
  return looksLikeSecret(reason) ? "" : reason.trim()
}

/** Why the state of a status is unknown. */
function unknownDetail(answer: PipelineAnswer | undefined): string {
  if (answer === undefined) return "the source did not answer"
  const state = answer.state.trim()
  if (state === "") return "the source named no status"
  if (state === "pending") return "the pipeline is still running"
  return `the source named the status '${state}'`
}

/** The wait between two questions. */
async function sleepOf(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** Wait for one status of the landed commit. */
async function waitForCheck(
  check: PipelineCheck,
  options: PipelineWaitOptions,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<PipelineOutcome> {
  let waited = 0
  let answer: PipelineAnswer | undefined
  while (true) {
    answer = await options.ask(check)
    if (answer !== undefined && (answer.state === "success" || answer.state === "failure")) {
      return {
        context: check.context,
        label: check.label,
        state: answer.state,
        detail: answer.state === "failure" ? safeReason(answer.reason) : "",
        waitedSeconds: waited,
      }
    }
    if (waited >= options.waitSeconds) break
    // The step never carries the wait past its bound: the commit has landed already.
    const step = Math.min(options.pollSeconds, options.waitSeconds - waited)
    await sleep(step * 1000)
    waited += step
  }
  return {
    context: check.context,
    label: check.label,
    state: "unknown",
    detail: unknownDetail(answer),
    waitedSeconds: waited,
  }
}

/**
 * Wait for the statuses of the landed commit that the repository asks for.
 *
 * A check that names a text in the commit message is asked only when the landed commit
 * carries that text: a commit that asks for no deployment is asked for no deployment.
 */
export async function waitForPipeline(options: PipelineWaitOptions): Promise<PipelineOutcome[]> {
  const sleep = options.sleep ?? sleepOf
  const outcomes: PipelineOutcome[] = []
  for (const check of options.checks) {
    if (check.commitContains !== "" && !options.commitMessage.includes(check.commitContains)) continue
    outcomes.push(await waitForCheck(check, options, sleep))
  }
  return outcomes
}
