import { renderMarkedOutput, type ContextPlan } from "../core/context-marks.js"
import { printResult } from "../logging/output.js"

/**
 * The output of the CLI with the marks of the context.
 *
 * The marks stand in the same output as the payload, around it: a context section holds what
 * its anchors enclose, so the payload has to lie between them (SRQ-HRN-095). A caller that
 * reads the payload alone drops the mark lines - every mark begins with the sentence
 * "Informative note to all agents:".
 */

/** Write the marks of a plan and the payload of a command. */
export function printWithMarks(plan: ContextPlan | undefined, payload: string): void {
  // The whole output is one write: a caller that joins what was written has to find the marks
  // on their own lines, so the line breaks belong to the output and not to the writes.
  printResult(renderMarkedOutput(plan, payload))
}

/** Write the marks of a plan and the JSON payload of a command. */
export function printJsonWithMarks(plan: ContextPlan | undefined, payload: unknown): void {
  printWithMarks(plan, JSON.stringify(payload, null, 2))
}
