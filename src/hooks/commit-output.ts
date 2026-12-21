import { commitPlan, decisionPlan } from "../core/context-plans.js"
import { renderMarkedOutput } from "../core/context-marks.js"

/**
 * The output of the commit gate: the marks of the commit and the confirmation of the approval.
 *
 * The gate names the request the approval serves - without a request there is no origin to
 * name, and the approval then carries no landmark.
 */
export function commitGateOutput(requestId: string | undefined, commitTree: string): { stdout?: string } {
  if (!requestId) return {}
  const confirmation = `The commit gate approved the tree ${commitTree} for request ${requestId}.`
  return { stdout: `${renderMarkedOutput(commitPlan(requestId), confirmation)}\n` }
}

/**
 * The output of the hook `post-commit` when the commit decides its request.
 *
 * The decision is recorded after the commit, so its landmark cannot ride on the output of the
 * gate: the hook that records it writes it, and the context learns that the request is decided.
 */
export function commitDecisionOutput(requestId: string, commitSha: string): { stdout: string } {
  const confirmation = `The commit ${commitSha.slice(0, 8)} decides the request ${requestId}: accepted.`
  return { stdout: `${renderMarkedOutput(decisionPlan([requestId]), confirmation)}\n` }
}
