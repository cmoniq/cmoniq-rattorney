import { buildTaskHistory } from "../core/task-history.js"
import { classifyTask, loadPredecessorClosure } from "../core/task-classification.js"
import { diffTaskSince, parseSinceTime } from "../core/task-diff.js"
import { taskPlan } from "../core/context-plans.js"
import { withShortTaskId } from "../core/task-short-id.js"
import { WorkEngine } from "../core/work-engine.js"
import { markedJsonResult, textResult } from "./mcp-results.js"
import { SESSION_PROPERTY } from "./mcp-session.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

/**
 * The tool that reads one task.
 *
 * The tool lives in its own module: the server file carries the tools of the request
 * contract and of the work, and the diff of a task needs the history beside the record.
 */
export const GET_TASK_TOOL = {
  name: "get_task",
  description: "Read full task (diff=true & since for changes).",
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
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
}

/**
 * Answer the call of the task tool.
 *
 * The record and the diff are both reads of the task document, so the store answers them.
 */
export async function runGetTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const task = await work.getTask(id)
  if (!task) return textResult(`Task ${id} does not exist.`)
  const diff = args.diff === true
  const since = typeof args.since === "string" ? args.since.trim() : ""
  if (diff && !since) {
    return textResult("The diff is measured against a time: pass `since` as well as `diff`.")
  }
  if (!diff && since) {
    return textResult("The time `since` is the measure of the diff: pass `diff` as well.")
  }
  if (diff && parseSinceTime(since) === undefined) {
    return textResult(`The time "${since}" cannot be read.`)
  }
  const history = buildTaskHistory(task)
  if (diff) return markedJsonResult(taskPlan(task), diffTaskSince(history, since))
  const nowMs = Date.now()
  const closure = await loadPredecessorClosure(deps.store, [task])
  const classification = classifyTask(task, closure, nowMs)
  return markedJsonResult(taskPlan(task), {
    ...withShortTaskId(task),
    effectiveStatus: classification.effectiveStatus,
    holdReasons: [...classification.holdReasons],
    currentSince: history.current.at,
  })
}
