import type { IncomingMessage, ServerResponse } from "node:http"
import type { Store } from "../store/types.js"
import { readBody } from "./http-answer.js"
import type { JsonRespond } from "./http-route-helpers.js"
import { handleRattorneyMcpRequest, type JsonRpcRequest, type RattorneyMcpDeps } from "./mcp-server.js"
import { runStoreOperation } from "./store-rpc.js"

/**
 * Full-access-only HTTP route handlers for `/mcp` and `/store/<op>`.
 *
 * Extracted from `http-server.ts` to keep the server dispatcher concise while preserving
 * identical JSON-RPC 2.0 and store RPC error semantics.
 */

/** Handle `POST /mcp` for full-access callers. */
export async function handleMcpHttpRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RattorneyMcpDeps,
  extraHeaders: Record<string, string>,
  respond: JsonRespond,
): Promise<void> {
  const body = await readBody(req)
  if (!body.ok) {
    respond(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "The request body is too large." } })
    return
  }
  let parsed: unknown
  try {
    parsed = body.text.trim() ? JSON.parse(body.text) : null
  } catch {
    respond(400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error: invalid JSON" },
    })
    return
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as JsonRpcRequest).method !== "string") {
    respond(400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: a JSON-RPC 2.0 object with a method is expected." },
    })
    return
  }
  const response = await handleRattorneyMcpRequest(parsed as JsonRpcRequest, deps)
  if (!response) {
    // A notification carries no answer - the caller is not waiting for one.
    res.writeHead(204, extraHeaders)
    res.end()
    return
  }
  respond(200, response)
}

/** Handle `POST /store/<op>` for full-access callers. */
export async function handleStoreHttpRoute(
  req: IncomingMessage,
  route: string,
  store: Store,
  respond: JsonRespond,
): Promise<void> {
  const op = decodeURIComponent(route.slice("/store/".length))
  const body = await readBody(req)
  if (!body.ok) {
    respond(413, { error: { kind: "invalid_request", message: "The request body is too large." } })
    return
  }
  let args: Record<string, unknown> = {}
  if (body.text.trim()) {
    try {
      const parsed = JSON.parse(body.text) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>
      } else {
        respond(400, { error: { kind: "invalid_request", message: "The arguments must be a JSON object." } })
        return
      }
    } catch {
      respond(400, { error: { kind: "invalid_request", message: "Parse error: invalid JSON" } })
      return
    }
  }
  const outcome = await runStoreOperation(op, args, store)
  respond(outcome.status, outcome.body)
}
