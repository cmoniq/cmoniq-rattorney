import { buildTaskHistory } from "../core/task-history.js"
import { openHoldsForTask } from "../core/request-holds.js"
import { openTask } from "../core/task-reservation.js"
import { diffTaskSince, parseSinceTime } from "../core/task-diff.js"
import { taskPlan } from "../core/context-plans.js"
import { withShortTaskId } from "../core/task-short-id.js"
import { WorkEngine } from "../core/work-engine.js"
import { markedJsonResult, refusalResult } from "./mcp-results.js"
import { SESSION_PROPERTY, namedSession } from "./mcp-session.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

/**
 * The tool that reads one task.
 *
 * The tool lives in its own module: the server file carries the tools of the request
 * contract and of the work, and the diff of a task needs the history beside the record.
 */
export const GET_TASK_TOOL = {
  name: "get_task",
  description: "Read full task (diff=true & since for changes); reserves an open, unclaimed task for your session for 5 minutes.",
  inputSchema: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      id: { type: "string" },
      diff: { type: "boolean" },
      since: { type: "string" },
    },
    required: ["id"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
}

/**
 * Answer the call of the task tool.
 *
 * The record and the diff are both answers about the task document. Either of them opens the task,
 * so an open task that nobody has claimed is reserved for the session that the call names.
 */
export async function runGetTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const id = typeof args.id === "string" ? args.id.trim() : ""
  if (!id) return refusalResult("REFUSED: a task id is required.")
  const diff = args.diff === true
  const since = typeof args.since === "string" ? args.since.trim() : ""
  if (diff && !since) {
    return refusalResult("The diff is measured against a time: pass `since` as well as `diff`.")
  }
  if (!diff && since) {
    return refusalResult("The time `since` is the measure of the diff: pass `diff` as well.")
  }
  if (diff && parseSinceTime(since) === undefined) {
    return refusalResult(`The time "${since}" cannot be read.`)
  }
  const opened = await openTask(deps.store, id, namedSession(args, deps.env), new Date(), "mcp")
  if (!opened) return refusalResult(`Task ${id} does not exist.`)
  const { task, classification } = opened
  const claimHint = opened.claimHint ? { claimHint: opened.claimHint } : {}
  const history = buildTaskHistory(task)
  if (diff) return markedJsonResult(taskPlan(task), { ...claimHint, ...diffTaskSince(history, since) })
  const openHolds = await openHoldsForTask(deps.store, task)
  const work = deps.work ?? new WorkEngine(deps.store, undefined, { env: deps.env })
  const assessment = work.assessTaskCapabilities(task)
  return markedJsonResult(taskPlan(task), {
    ...claimHint,
    ...withShortTaskId(task),
    ...(openHolds.length > 0 ? { openHolds } : {}),
    ...(!assessment.available
      ? {
          missingRequiredCapabilities: assessment.missing,
          ...(assessment.reassignmentHint ? { reassignmentHint: assessment.reassignmentHint } : {}),
        }
      : {}),
    effectiveStatus: classification.effectiveStatus,
    holdReasons: [...classification.holdReasons],
    isReady: classification.isReady,
    currentSince: history.current.at,
  })
}
