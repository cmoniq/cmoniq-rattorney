import { ALL_TASK_STATUSES, TASK_RESOLUTIONS } from "../core/work-model.js"
import { FOCUS_WORK_TOOL } from "./mcp-focus-work.js"
import { GET_TASK_HISTORY_TOOL } from "./mcp-task-history.js"
import { GET_TASK_TOOL } from "./mcp-task.js"
import { SESSION_PROPERTY } from "./mcp-session.js"
import {
  TASK_CREATE_ARGUMENT_SCHEMA,
  TASK_CREATE_DESCRIPTION,
} from "./task-create-argument.js"
import {
  TASK_UPDATE_ARGUMENT_SCHEMA,
  TASK_UPDATE_DESCRIPTION,
} from "./task-update-argument.js"

/**
 * The work tools of the MCP server: tasks, incidents and memories.
 *
 * Two tiers on purpose: a listing carries the compact summary only, so that thirty tasks
 * never fill the context window of the agent; the full record waits for `get_task`, `get_incident`, or `get_memory`.
 */
export const WORK_TOOL_DEFINITIONS = [
  FOCUS_WORK_TOOL,
  {
    name: "list_tasks",
    description: "List compact task summaries (omits audit-plans chain unless chain or includeAll is set; call get_task for full record).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string" },
        status: { type: "string", description: ALL_TASK_STATUSES.join(", ") },
        chain: { type: "string" },
        includeAll: { type: "boolean", description: "Include machine-generated audit-plans tasks." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "list_ready_tasks",
    description: "List open, unclaimed tasks with resolved predecessors (summaries).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string" },
        chain: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  GET_TASK_TOOL,
  GET_TASK_HISTORY_TOOL,
  {
    name: "list_incidents",
    description: "List compact incident summaries (call get_incident for full record).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string" },
        status: { type: "string", description: "open, investigating, mitigated, resolved" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_incident",
    description: "Read full incident record.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "create_task",
    description: TASK_CREATE_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        ...TASK_CREATE_ARGUMENT_SCHEMA.properties,
      },
      required: ["title", "project"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "claim_task",
    description: "Claim a task with a lease.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        worktree: { type: "string" },
        branch: { type: "string" },
        leaseMinutes: { type: "number", description: "Default 30." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "release_task",
    description: "Release a claimed task.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        force: { type: "boolean" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "update_task",
    description: TASK_UPDATE_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        ...TASK_UPDATE_ARGUMENT_SCHEMA.properties,
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "close_task",
    description: "Close a task (completed requires all checks passed/skipped unless force=true).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        resolution: { type: "string", enum: [...TASK_RESOLUTIONS], description: "Default: completed." },
        force: { type: "boolean" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "report_incident",
    description: "Report an incident with severity and observed evidence.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        title: { type: "string" },
        project: { type: "string" },
        severity: { type: "string", enum: ["low", "medium", "high", "critical"], description: "Default: medium." },
        evidence: { type: "string" },
      },
      required: ["title", "project"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "update_incident",
    description: "Update incident status, root cause, or linked remediation task.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        status: { type: "string", enum: ["open", "investigating", "mitigated", "resolved"] },
        rootCause: { type: "string" },
        linkTask: { type: "string" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "add_memory",
    description: "Store an immutable Markdown memory (supersede prior ids if correcting).",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "Verbatim Markdown body." },
        title: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD (default today)." },
        tags: { type: "array", items: { type: "string" } },
        id: { type: "string" },
        supersedes: { type: "array", items: { type: "string" } },
      },
      required: ["body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "list_memories",
    description: "List compact memory summaries (call get_memory for body).",
    inputSchema: {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
        since: { type: "string", description: "YYYY-MM-DD." },
        until: { type: "string", description: "YYYY-MM-DD." },
        supersedes: { type: "string" },
        limit: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_memory",
    description: "Read one memory in full.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "search_memories",
    description: "Search memories by text (returns summaries).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        since: { type: "string", description: "YYYY-MM-DD." },
        until: { type: "string", description: "YYYY-MM-DD." },
        limit: { type: "number" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
] as const
