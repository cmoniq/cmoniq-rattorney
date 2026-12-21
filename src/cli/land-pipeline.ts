import type { PipelineOutcome } from "../land/land-pipeline.js"
import { pipelineLines as linesOfPipeline } from "../land/land-pipeline-report.js"
import { pipelineWaitOf as waitOfPipeline, type PipelineWait } from "../land/land-pipeline-wait.js"

/**
 * The pipeline of the landed commit, seen from the command line (SRQ-RAT-166).
 *
 * The wait happens only when the user turned the feature on and the repository names a
 * source; the state of the pipeline is a part of the output of the landing and never
 * changes its result.
 */

/**
 * The wait of the landing for the pipeline of the landed commit.
 *
 * The answer is `undefined` when the landing stays on this machine: there is no pipeline
 * to wait for.
 */
export function pipelineWaitOf(repoRoot: string, remote: string): PipelineWait | undefined {
  if (remote === "") return undefined
  return waitOfPipeline({ repoRoot, remote, env: process.env })
}

/** The lines of the report of the pipeline of the landed commit. */
export function pipelineLines(outcomes: readonly PipelineOutcome[]): string[] {
  return linesOfPipeline(outcomes)
}
