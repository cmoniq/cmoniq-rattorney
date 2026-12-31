import { openHoldsForTask } from "../core/request-holds.js"
import { WorkEngine } from "../core/work-engine.js"
import type { TaskStatus } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { inferClaimWorktree } from "../worktree/claimed-worktrees.js"
import { jsonResult, refusalResult } from "./mcp-results.js"
import { resolveSession } from "./mcp-session.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"
import { readTaskHandoffArgument } from "./task-handoff-argument.js"

/** The MCP tools that take a task and give it back: `claim_task` and `release_task`. */

export async function runClaimTask(args: Record<string, unknown>, deps: RattorneyMcpDeps): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store, undefined, { env: deps.env })
  const id = typeof args.id === "string" ? args.id.trim() : ""
  if (!id) return refusalResult("REFUSED: a task id is required.")
  const sessionId = await resolveSession(args, deps)
  const explicitWorktree = typeof args.worktree === "string" && args.worktree.trim() ? args.worktree : undefined
  const explicitBranch = typeof args.branch === "string" && args.branch.trim() ? args.branch : undefined
  const inferred = !explicitWorktree || !explicitBranch ? inferClaimWorktree(sessionId, deps.repoRoot) : {}
  const worktree = explicitWorktree ?? inferred.worktree
  const branch = explicitBranch ?? inferred.branch
  const res = await work.claimTask({
    taskId: id,
    sessionId,
    ...(worktree ? { worktree } : {}),
    ...(branch ? { branch } : {}),
    ...(typeof args.leaseMinutes === "number" ? { leaseMs: args.leaseMinutes * 60_000 } : {}),
    ...(args.ignoreHandoff === true ? { ignoreHandoff: true } : {}),
    ...(args.parallel === true ? { parallel: true } : {}),
    origin: "mcp",
  })
  if (!res.ok || !res.value) return refusalResult(res.detail ?? `Task ${id} could not be claimed.`)
  const openHolds = await openHoldsForTask(deps.store, res.value)
  return jsonResult({
    ...(res.parallelNotice ? { parallelNotice: res.parallelNotice } : {}),
    ...summarizeTask(res.value),
    ...(openHolds.length > 0 ? { openHolds } : {}),
  })
}

export async function runReleaseTask(args: Record<string, unknown>, deps: RattorneyMcpDeps): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store, undefined, { env: deps.env })
  const id = typeof args.id === "string" ? args.id.trim() : ""
  if (!id) return refusalResult("REFUSED: a task id is required.")
  const handoff = readTaskHandoffArgument(args.handoff, { allowNull: false })
  if (handoff && !handoff.ok) {
    if (handoff.violations?.length) reportInputRefusals(handoff.violations)
    return refusalResult(handoff.detail)
  }
  const res = await work.releaseTask({
    taskId: id,
    sessionId: await resolveSession(args, deps),
    force: args.force === true,
    ...(handoff?.ok && handoff.value !== null ? { handoff: handoff.value } : {}),
    ...(args.note !== undefined ? { note: args.note as string } : {}),
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
  })
  if (res.violations?.length) reportInputRefusals(res.violations)
  if (!res.ok || !res.value) return refusalResult(res.detail ?? `Task ${id} could not be released.`)
  const openHolds = await openHoldsForTask(deps.store, res.value)
  return jsonResult({
    ...summarizeTask(res.value),
    ...(openHolds.length > 0 ? { openHolds } : {}),
    ...(res.concludedStaleRequests?.length ? { concludedStaleRequests: res.concludedStaleRequests } : {}),
    ...(res.openLinkedRequests?.length ? { openLinkedRequests: res.openLinkedRequests } : {}),
  })
}
