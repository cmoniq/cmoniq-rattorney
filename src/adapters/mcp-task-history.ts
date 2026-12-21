import { readTaskHistory } from "../core/task-history.js"
import { jsonResult, textResult } from "./mcp-results.js"
import { SESSION_PROPERTY } from "./mcp-session.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

/**
 * The tool that reads the history of a task.
 *
 * The tool lives in its own module: the history of a task is read from the task
 * document, and the server file carries the tools of the request contract and of the
 * work.
 */
export const GET_TASK_HISTORY_TOOL = {
  name: "get_task_history",
  description:
    "Read the history of a task: every earlier version of it in the order of the changes, with the time and the session of each change, and the state it has now.",
  inputSchema: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      id: { type: "string", description: "The task id, e.g. task:2026-11-27-example." },
    },
    required: ["id"],
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
}

/**
 * Answer the call of the history tool.
 *
 * The history is a read of the task document, so the store answers it.
 */
export async function runGetTaskHistory(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const history = await readTaskHistory(deps.store, id)
  if (!history) return textResult(`Task ${id} does not exist.`)
  return jsonResult(history)
}
