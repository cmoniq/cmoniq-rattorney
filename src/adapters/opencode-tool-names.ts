import type { FeatureKey } from "../charter/features.js"

/**
 * The names of the tools the adapter registers.
 *
 * The sets tell the adapter which tools belong to the request contract, to tasks,
 * to incidents, and to memory: both the write gate and feature toggles read them.
 */

const CONTAINER_TOOLS = new Set(["execute"])

const REQUEST_TOOLS = new Set([
  "read_request",
  "clarify_request",
  "validate_request",
  "add_request_hold",
  "lift_request_hold",
  "list_session_requests",
  "get_request_thread",
  "list_open_requests",
  "close_requests",
])

const TASK_TOOLS = new Set([
  "list_tasks",
  "list_ready_tasks",
  "get_task",
  "get_task_history",
  "create_task",
  "claim_task",
  "release_task",
  "update_task",
  "close_task",
])

const INCIDENT_TOOLS = new Set([
  "list_incidents",
  "get_incident",
  "report_incident",
  "update_incident",
])

/** The combined work tools: tasks and incidents. */
const WORK_TOOLS = new Set([...TASK_TOOLS, ...INCIDENT_TOOLS])

/**
 * The memory tools: the shared long-term memory of every worktree.
 *
 * Exempt from the request-contract write gate because a memory is not a repository edit.
 */
const MEMORY_TOOLS = new Set([
  "add_memory",
  "list_memories",
  "get_memory",
  "search_memories",
])

/** The focus tool: declaring work focus is never a repository edit or a counted pre-reading read. */
const FOCUS_TOOLS = new Set(["focus_work"])

/** Strip an MCP server namespace prefix from an attorney tool name. */
function bareAttorneyToolName(toolName: string): string {
  const trimmed = toolName.trim()
  const match = trimmed.match(/^(?:mcp_+)?rattorney(?:__|[_:/])(.+)$/i)
  return match ? match[1] : trimmed
}

/** Map a rattorney tool name to the feature flag that governs it. */
function featureForTool(toolName: string): FeatureKey | undefined {
  const bare = bareAttorneyToolName(toolName)
  if (REQUEST_TOOLS.has(bare)) return "requests"
  if (TASK_TOOLS.has(bare)) return "tasks"
  if (INCIDENT_TOOLS.has(bare)) return "incidents"
  if (MEMORY_TOOLS.has(bare)) return "memories"
  return undefined
}

export {
  CONTAINER_TOOLS,
  FOCUS_TOOLS,
  INCIDENT_TOOLS,
  MEMORY_TOOLS,
  REQUEST_TOOLS,
  TASK_TOOLS,
  WORK_TOOLS,
  bareAttorneyToolName,
  featureForTool,
}
