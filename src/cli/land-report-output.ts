import {
  wayOutOfDeferredPush,
  wayOutOfFailedAfterHook,
  wayOutOfLocalOnlyCommits,
  wayOutOfOpenTasks,
  wayOutOfPrimarySync,
  wayOutOfQueuedWrites,
  wayOutOfUncommittedEntries,
} from "../land/land-way-out.js"
import type { LandResult } from "../land/land-branch.js"
import type { LandOpenTaskWarning } from "../land/land-open-tasks.js"
import { pipelineLines } from "./land-pipeline.js"

/**
 * The report of a landed branch.
 *
 * Every open end that the landing leaves behind - the deferred push, the local-only commits, the
 * uncommitted work of the primary checkout, the queued writes that did not reach the board -
 * names the command that resolves it (SRQ-RAT-168).
 */

/** What the report of a landing needs to know. */
export interface LandReportFacts {
  /** The branch that landed. */
  readonly branch: string
  /** The branch the work landed in. */
  readonly base: string
  /** The result of the landing. */
  readonly result: LandResult
  /** What happened to the writes that waited in the outbox. */
  readonly replay: { readonly sent: number; readonly problem?: string }
  /** The remote the landing published to, empty when it stayed on this machine. */
  readonly remote: string
  /** The remote the landing would push to, empty when there is none. */
  readonly candidate: string
  /** The path of the primary checkout, when the repository has one. */
  readonly primary: string | undefined
  /** The lines of the release status: one line per tool that carries unreleased changes. */
  readonly releaseLines: readonly string[]
  /** The refusal of the release status, when the command of the status did not answer. */
  readonly releaseRefusal?: string
  /** Open or ongoing tasks referenced by landed commits or still claimed by the landing session. */
  readonly openTasks?: readonly LandOpenTaskWarning[]
}

/** Deduplicated way-out commands across open tasks, preserving encounter order. */
function uniqueWayOuts(tasks: readonly LandOpenTaskWarning[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const task of tasks) {
    for (const command of task.wayOut) {
      if (!seen.has(command)) {
        seen.add(command)
        out.push(command)
      }
    }
  }
  return out
}

/** The lines of the report of a landed branch. */
export function landReportLines(facts: LandReportFacts): string[] {
  const { branch, base, result, replay, remote, candidate, primary, releaseLines, releaseRefusal, openTasks } = facts
  return [
    `The branch ${branch} landed in ${base}.`,
    `Commits: ${result.commits.length > 0 ? result.commits.join(", ") : "none"}`,
    `The landing is marked by ${result.landedRef}`,
    ...(replay.sent > 0 ? [`${replay.sent} queued write(s) went to the board before the landing.`] : []),
    ...(replay.problem
      ? [`The queued writes did not reach the board: ${replay.problem}`, wayOutOfQueuedWrites()]
      : []),
    // The landing stays on this machine when the remote does not answer, and the push waits.
    ...(remote === "" && candidate !== ""
      ? ["The push waits for the board.", wayOutOfDeferredPush(candidate, base)]
      : []),
    // What the landing did to the primary checkout (SRQ-RAT-163, SRQ-RAT-164).
    ...(result.primaryRealignBackupRef !== ""
      ? [
          `The local ${base} was automatically realigned onto ${remote}/${base} (backup: ${result.primaryRealignBackupRef}).`,
        ]
      : []),
    ...(!result.primarySynced && result.primarySyncWarning !== ""
      ? [
          `WARNING: the primary checkout did not advance to ${result.landedSha.slice(0, 9)}:`,
          result.primarySyncWarning,
          ...(result.localOnlyCommits.length === 0 && remote !== ""
            ? [wayOutOfPrimarySync(primary, remote, base)]
            : []),
        ]
      : []),
    ...(result.localOnlyCommits.length > 0
      ? [
          `The local ${base} holds ${result.localOnlyCommits.length} commit(s) that the landing did not carry:`,
          ...result.localOnlyCommits.map((commit) => `  ${commit}`),
          wayOutOfLocalOnlyCommits(),
        ]
      : []),
    ...(result.uncommittedEntries.length > 0
      ? [
          `The primary checkout carries ${result.uncommittedEntries.length} uncommitted entry/entries:`,
          ...result.uncommittedEntries.map((entry) => `  ${entry}`),
          wayOutOfUncommittedEntries(primary),
        ]
      : []),
    `Removed worktrees: ${result.removedWorktrees.length > 0 ? result.removedWorktrees.join(", ") : "none"}`,
    `Removed branches: ${result.removedBranches.length > 0 ? result.removedBranches.join(", ") : "none"}`,
    // The warning about the documentation the landing may be missing (SRQ-RAT-165): it names
    // the commits that change the behaviour without a page, and the landing stands.
    ...(result.documentationWarning ? [`WARNING: ${result.documentationWarning}`] : []),
    // A command that ran after the landing and failed is a warning that names the command
    // (SRQ-RAT-161): the landing stands, and the step that is still open is named.
    ...result.afterRuns
      .filter((run) => !run.ok)
      .map((run) => [
        `The command \`${run.command}\` of the repository configuration failed after the landing (exit code ${run.code}):`,
        ...(run.output !== "" ? [run.output] : []),
        wayOutOfFailedAfterHook(run.command),
      ])
      .flat(),
    ...pipelineLines(result.pipeline),
    // The tools that carry unreleased changes: the landing names them, and it creates
    // nothing (SRQ-RAT-183).
    ...releaseLines.map((line) => `The published tool with unreleased changes: ${line}`),
    ...(releaseRefusal !== undefined ? [`WARNING: the release status could not be read: ${releaseRefusal}`] : []),
    // Open or ongoing tasks referenced by landed commits or claimed by the landing session (SRQ-RAT-168).
    ...(openTasks && openTasks.length > 0
      ? [
          `WARNING: ${openTasks.length} linked or claimed task(s) remain open after landing:`,
          ...openTasks.map((task) => {
            const v = task.verificationSummary
            return `  - ${task.shortId} [${task.status}] (${v.passed}/${v.total} checks passed; via ${task.matchedBy.join("+")}) ${task.title}`
          }),
          wayOutOfOpenTasks(uniqueWayOuts(openTasks)),
        ]
      : []),
  ]
}
