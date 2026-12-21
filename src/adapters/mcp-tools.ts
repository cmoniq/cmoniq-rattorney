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
