import { existsSync } from "node:fs"
import { join } from "node:path"
import { focusWorkDescription } from "@cmoniq/cmoniq-ide-adapter"
import { VERSION } from "../cli/help.js"
import { mergeFeatures, type FeatureKey, type FeaturesConfig } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { listRegisteredProjects } from "../core/requirement-search.js"
import { InvalidMemoryKindError } from "../core/memory-model.js"
import { ShortTaskIdError } from "../core/task-short-id.js"
import { ConflictError } from "../store/types.js"
import { causeOf } from "../logging/output.js"
import { endCallLine, endFailedCallLine, openCallLine } from "../logging/outcome-line.js"
import { focusWorkToolAvailable } from "./mcp-focus-work.js"
import { featureForTool } from "./opencode-tool-names.js"
import { textResult } from "./mcp-results.js"
import { REQUEST_TOOL_HANDLERS, withMcpSessionCheckout } from "./mcp-request-handlers.js"
import { publishContractState, resolveSession } from "./mcp-session.js"
import { RATTORNEY_MCP_TOOLS, withClaudeDeferralMeta } from "./mcp-tools.js"
import type { JsonRpcRequest, JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"
import { resolveWorkToolArgs } from "./task-short-id.js"
import { WORK_TOOL_HANDLERS } from "./mcp-work-handlers.js"
import { WORKTREE_TOOL_HANDLERS } from "./mcp-worktree-handlers.js"
import {
  createMcpSelfReloadController,
  hashMcpTools,
  runStdioJsonRpcLoop,
  type McpSelfReloadController,
} from "./mcp-self-reload.js"

// The tool list and the types of the server are public API of this module; they live in
// modules of their own, and they are still reachable here.
export { RATTORNEY_MCP_TOOLS } from "./mcp-tools.js"
export type { JsonRpcRequest, JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

const PROTOCOL_VERSION = "2024-11-05"
const SERVER_INFO = {
  name: "rattorney",
  version: VERSION,
}

const TOOL_NAMES = new Set<string>(RATTORNEY_MCP_TOOLS.map((tool) => tool.name))

/** The tools that change the contract state of a session - the state travels after them. */
const MUTATING_REQUEST_TOOLS = new Set([
  "read_request",
  "clarify_request",
  "validate_request",
  "close_requests",
])

/**
 * The request tools that work on the session of the conversation.
 *
 * A shared server cannot know which chat a call belongs to: without a session it falls back to
 * the newest message of the checkout, and that is the chat that wrote last - another one. In
 * strict mode these tools therefore need the session of the call.
 */
const SESSION_SCOPED_REQUEST_TOOLS = new Set([
  ...MUTATING_REQUEST_TOOLS,
  "list_session_requests",
  "list_open_requests",
])

const FEATURE_ENABLE_FLAGS: Readonly<Record<FeatureKey, string>> = {
  requests: "--requests",
  tasks: "--tasks",
  incidents: "--incidents",
  memories: "--memories",
  reqcoonLookup: "--reqcoon-lookup",
  commitGate: "--commit-gate",
  commitFormat: "--commit-format",
  worktrees: "--worktrees",
  pipelineWait: "--pipeline-wait",
  documentationWarning: "--documentation-warning",
  promptProvenance: "--prompt-provenance",
}

function worktreeToolAvailable(features: FeaturesConfig, repoRoot?: string): boolean {
  if (features.worktrees) return true
  return typeof repoRoot === "string" && repoRoot.length > 0 && existsSync(join(repoRoot, ".rattorney", "worktree.json"))
}

function reqcoonPropertiesActive(
  features: FeaturesConfig,
  repoRoot?: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!isReqcoonActive(features, env)) return false
  if (typeof repoRoot !== "string" || repoRoot.length === 0) return true
  return listRegisteredProjects(repoRoot).length > 0
}

function filterMcpTools(
  features: FeaturesConfig,
  deps: Pick<RattorneyMcpDeps, "requireSession" | "repoRoot" | "env"> = {},
): readonly unknown[] {
  const requireSession = deps.requireSession === true
  const showWorktree = worktreeToolAvailable(features, deps.repoRoot)
  const showFocusWork = focusWorkToolAvailable(deps.env)
  const showReqcoon = reqcoonPropertiesActive(features, deps.repoRoot, deps.env)
  return RATTORNEY_MCP_TOOLS.filter((tool) => {
    if (tool.name === "create_session_worktree") return showWorktree
    if (tool.name === "focus_work") return showFocusWork
    const feature = featureForTool(tool.name)
    return !feature || features[feature]
  }).map((tool) => {
    if (tool.name === "focus_work") {
      return { ...tool, description: focusWorkDescription(deps.env) }
    }
    if (tool.name === "read_request") {
      if (showReqcoon && showFocusWork && features.tasks && features.incidents) return tool
      const cloned = structuredClone(tool) as {
        name: string
        inputSchema?: {
          properties?: {
            focus?: unknown
            requests?: { items?: { properties?: Record<string, unknown> } }
          }
        }
      }
      if (!showFocusWork && cloned.inputSchema?.properties) delete cloned.inputSchema.properties.focus
      const reqProps = cloned.inputSchema?.properties?.requests?.items?.properties
      if (reqProps) {
        if (!showReqcoon) {
          delete reqProps.requirements
          delete reqProps.concepts
        }
        if (!features.tasks) delete reqProps.taskId
        if (!features.incidents) delete reqProps.incidentId
      }
      return cloned
    }
    if (tool.name === "create_task" || tool.name === "update_task") {
      if (showReqcoon && showFocusWork) return tool
      const cloned = structuredClone(tool) as {
        name: string
        inputSchema?: { properties?: Record<string, unknown> }
      }
      const props = cloned.inputSchema?.properties
      if (props) {
        if (!showReqcoon) delete props.requirements
        if (!showFocusWork) {
          delete props.taskFocus
          delete props.focusStep
        }
      }
      return cloned
    }
    return tool
  }).map(tool => {
    const withSession =
      !requireSession || !SESSION_SCOPED_REQUEST_TOOLS.has(tool.name)
        ? tool
        : {
            ...tool,
            inputSchema: {
              ...(tool.inputSchema as Record<string, unknown>),
              required: [
                ...new Set([
                  ...(Array.isArray((tool.inputSchema as Record<string, unknown>).required)
                    ? ((tool.inputSchema as Record<string, unknown>).required as string[])
                    : []),
                  "session",
                ]),
              ],
            },
          }
    return withClaudeDeferralMeta(withSession)
  })
}

/**
 * Pure JSON-RPC 2.0 handler of the rattorney MCP server.
 *
 * Returns `null` for notifications (messages without an `id`).
 */
export async function handleRattorneyMcpRequest(
  msg: JsonRpcRequest,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse | null> {
  const features = mergeFeatures(deps.features)
  const isNotification = msg.id === undefined
  const id = msg.id ?? null

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return null
  }

  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: SERVER_INFO,
      },
    }
  }

  if (msg.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} }
  }

  if (msg.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: filterMcpTools(features, deps) },
    }
  }

  if (msg.method === "tools/call") {
    const call = openCallLine(toolNameOf(msg), "mcp")
    try {
      const response = await answerToolCall(msg, deps, features)
      // The error code is the code the call ended with; a call that answered carries none.
      endCallLine(call, response.error?.code ?? 0)
      return response
    } catch (err) {
      endFailedCallLine(call, causeOf(err))
      throw err
    }
  }

  if (isNotification) return null
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${msg.method}`,
    },
  }
}

/** The name of the tool that a call asks for. */
function toolNameOf(msg: JsonRpcRequest): string {
  const params = msg.params ?? {}
  return typeof params.name === "string" ? params.name : ""
}

/**
 * Answers a tool call of the client.
 *
 * The answer is a result or an error: the code of the error is the code the call ended
 * with, and the outcome line of the call writes it as `exit_code`.
 */
async function answerToolCall(
  msg: JsonRpcRequest,
  deps: RattorneyMcpDeps,
  features: FeaturesConfig,
): Promise<JsonRpcResponse> {
  const id = msg.id ?? null
  const params = msg.params ?? {}
  const toolName = toolNameOf(msg)
  const args =
    params.arguments && typeof params.arguments === "object"
      ? (params.arguments as Record<string, unknown>)
      : {}

  if (!TOOL_NAMES.has(toolName)) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Unknown tool "${toolName}". The rattorney MCP server offers ${[...TOOL_NAMES].join(", ")}.`,
      },
    }
  }

  const requiredFeature = featureForTool(toolName)
  if (requiredFeature && !features[requiredFeature]) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32002,
        message: `Tool "${toolName}" is disabled because feature "${requiredFeature}" is off. Enable it with \`rattorney config set ${FEATURE_ENABLE_FLAGS[requiredFeature]} true\`.`,
      },
    }
  }

  try {
    let result: JsonRpcResponse["result"]
    const requestHandler = REQUEST_TOOL_HANDLERS[toolName]
    if (requestHandler) {
      if (deps.requireSession && SESSION_SCOPED_REQUEST_TOOLS.has(toolName) &&
          (typeof args.session !== "string" || !args.session.trim())) {
        return { jsonrpc: "2.0", id, error: {
          code: -32602, message: "Pass the current chat's thread ID as session for " + toolName + ".",
        } }
      }
      const session = await resolveSession(args, deps)
      const firstBatchRequest =
        Array.isArray(args.validations) && typeof (args.validations[0] as { request?: unknown })?.request === "string"
          ? ((args.validations[0] as { request: string }).request)
          : undefined
      const requestId = typeof args.request === "string" ? args.request : firstBatchRequest
      result = await withMcpSessionCheckout(deps, session, requestId, async (scoped) => {
        const res = await requestHandler(args, scoped, session)
        if (MUTATING_REQUEST_TOOLS.has(toolName)) {
          await publishContractState(session, scoped)
        }
        return res
      })
    } else {
      const worktreeHandler = WORKTREE_TOOL_HANDLERS[toolName]
      if (worktreeHandler) {
        result = await worktreeHandler(args, deps)
      } else {
        const handler = WORK_TOOL_HANDLERS[toolName]
        if (!handler) {
          return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool "${toolName}".` } }
        }
        const resolved = await resolveWorkToolArgs(deps.store, args)
        result = await handler(resolved.args, deps)
      }
    }
    return { jsonrpc: "2.0", id, result }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // A refused write is not an outage: the store answered, and the answer is "no".
    // Reported as a fail-open warning it would read like a result, and the agent would
    // believe that the write had happened - a short id that names no task is like that.
    if (err instanceof ConflictError || err instanceof ShortTaskIdError || err instanceof InvalidMemoryKindError) {
      const code = err instanceof ConflictError ? -32001 : -32602
      return { jsonrpc: "2.0", id, error: { code, message } }
    }
    // D14: a store that cannot be reached fails open - the agent keeps working and the
    // warning names what did not happen.
    const notice = `[rattorney] WARNING (${toolName}, fail-open): ${message}`
    deps.warn?.(notice)
    return { jsonrpc: "2.0", id, result: textResult(notice) }
  }
}

/**
 * Run the rattorney MCP server over newline-delimited JSON-RPC 2.0 stdio.
 *
 * stdout carries the JSON-RPC frames and nothing else - a stray line corrupts the stream.
 * When running over process.stdin, the server replaces itself in place via `process.execve`
 * once its dist changes and no call or buffered input remains in flight.
 */
export async function runRattorneyMcpServer(
  deps: RattorneyMcpDeps,
  io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = {
    input: process.stdin,
    output: process.stdout,
  },
  reloadOverride?: McpSelfReloadController | null,
): Promise<void> {
  const features = mergeFeatures(deps.features)
  const toolsHash = hashMcpTools(filterMcpTools(features, deps))
  const reload =
    reloadOverride === null
      ? undefined
      : reloadOverride ?? (io.input === process.stdin ? createMcpSelfReloadController({ warn: deps.warn }) : undefined)

  if (reload) {
    reload.setToolsHash(toolsHash)
    if (reload.alreadyInitialized && reload.previousToolsHash && reload.previousToolsHash !== toolsHash) {
      io.output.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`)
    }
  }

  await runStdioJsonRpcLoop({
    input: io.input,
    output: io.output,
    reload,
    onLine: async (rawLine) => {
      const line = rawLine.trim()
      if (!line) return
      let parsed: JsonRpcRequest
      try {
        parsed = JSON.parse(line) as JsonRpcRequest
      } catch {
        io.output.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          })}\n`,
        )
        return
      }
      if (parsed.method === "initialize") {
        reload?.markInitialized()
      }
      const response = await handleRattorneyMcpRequest(parsed, deps)
      if (response) {
        io.output.write(`${JSON.stringify(response)}\n`)
      }
    },
  })
}
