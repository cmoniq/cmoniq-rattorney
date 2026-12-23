import { REQUEST_TOOL_DEFINITIONS } from "./mcp-request-tools.js"
import { WORK_TOOL_DEFINITIONS } from "./mcp-work-tools.js"
import { CREATE_SESSION_WORKTREE_TOOL } from "./mcp-worktree-tools.js"

/**
 * The tools the rattorney MCP server offers: the request tools, the worktree tool and the work tools.
 *
 * The worktree tool stands next to the request tools: the worktree of a session belongs to
 * rattorney, and the recording of a message creates it as well.
 */
export const RATTORNEY_MCP_TOOLS = [
  ...REQUEST_TOOL_DEFINITIONS,
  CREATE_SESSION_WORKTREE_TOOL,
  ...WORK_TOOL_DEFINITIONS,
] as const

/**
 * Turn-1 hot-path rattorney MCP tools kept eagerly loaded under Claude Code `alwaysLoad: true`.
 *
 * Every other rattorney tool carries standard MCP `_meta["anthropic/alwaysLoad"]: false` so
 * Claude Code defers situational tools behind ToolSearch until needed, while non-Anthropic
 * providers running with `ENABLE_TOOL_SEARCH=false` ignore deferral completely.
 */
export const ALWAYS_LOADED_CLAUDE_MCP_TOOLS = new Set([
  "read_request",
  "validate_request",
  "focus_work",
  "search_memories",
  "get_memory",
])

/** Standard MCP `_meta` payload telling Claude Code to keep a tool behind ToolSearch. */
const DEFERRED_CLAUDE_MCP_META = { "anthropic/alwaysLoad": false } as const

/** Attach `_meta["anthropic/alwaysLoad"]: false` to any non-hot-path rattorney MCP tool. */
export function withClaudeDeferralMeta<T extends { readonly name: string }>(tool: T): T {
  if (ALWAYS_LOADED_CLAUDE_MCP_TOOLS.has(tool.name)) return tool
  const rawMeta = (tool as unknown as { _meta?: unknown })._meta
  const existingMeta =
    typeof rawMeta === "object" && rawMeta !== null ? (rawMeta as Record<string, unknown>) : undefined
  return { ...tool, _meta: { ...existingMeta, ...DEFERRED_CLAUDE_MCP_META } }
}
