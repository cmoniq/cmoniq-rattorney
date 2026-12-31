import { renderMarkedOutput, type ContextPlan } from "../core/context-marks.js"
import { withBatchWarningField } from "./context-output.js"
import type { JsonRpcResponse } from "./mcp-types.js"

/** The result of a tool call that answers with text. */
export function textResult(text: string): JsonRpcResponse["result"] {
  return { content: [{ type: "text", text }] }
}

/** The result of a tool call that refused or could not complete the requested operation. */
export function refusalResult(text: string): JsonRpcResponse["result"] {
  return { content: [{ type: "text", text }], isError: true }
}

/** Whether an MCP tool result carries the standard `isError: true` refusal marker. */
export function isToolErrorResult(result: unknown): boolean {
  return result !== null && typeof result === "object" && (result as { isError?: unknown }).isError === true
}

/** The result of a tool call that answers with a document. */
export function jsonResult(payload: unknown): JsonRpcResponse["result"] {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] }
}

/** The result of a tool call that answers with text inside the marks of the context. */
export function markedTextResult(plan: ContextPlan | undefined, text: string): JsonRpcResponse["result"] {
  return { content: [{ type: "text", text: renderMarkedOutput(plan, text) }] }
}

/** The result of a tool call that answers with a document inside the marks of the context. */
export function markedJsonResult(
  plan: ContextPlan | undefined,
  payload: unknown,
  warning?: string,
): JsonRpcResponse["result"] {
  const document = typeof payload === "object" && payload !== null ? withBatchWarningField(payload, warning) : payload
  return { content: [{ type: "text", text: renderMarkedOutput(plan, JSON.stringify(document, null, 2)) }] }
}
