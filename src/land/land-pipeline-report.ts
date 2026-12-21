import type { PipelineOutcome } from "./land-pipeline.js"

/**
 * The report of the pipeline of the landed commit (SRQ-RAT-166).
 *
 * The report is a part of the output of the landing: the state of the pipeline never changes
 * the result of the landing, so a failure of the pipeline is a warning and not a refusal.
 */

/** The line of one status of the pipeline. */
export function pipelineLine(outcome: PipelineOutcome): string {
  if (outcome.state === "success") {
    return `The pipeline: ${outcome.label} succeeded.`
  }
  if (outcome.state === "failure") {
    const reason = outcome.detail === "" ? "" : ` - ${outcome.detail}`
    return `WARNING: the pipeline failed: ${outcome.label} failed${reason}.`
  }
  return `The pipeline: the state of ${outcome.label} is unknown - ${outcome.detail} (waited ${outcome.waitedSeconds} seconds).`
}

/** The lines of the report of the pipeline of the landed commit. */
export function pipelineLines(outcomes: readonly PipelineOutcome[]): string[] {
  return outcomes.map(pipelineLine)
}
