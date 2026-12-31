import { MEMORY_KINDS } from "../core/memory-model.js"
import { TAG_LIST_SCHEMA } from "../core/tags.js"
import { EFFECTIVE_TASK_STATUSES } from "../core/task-classification.js"
import { HANDOFF_ACTORS } from "../core/task-handoff.js"
import { ALL_TASK_STATUSES, TASK_RESOLUTIONS } from "../core/work-model.js"
import { FOCUS_WORK_TOOL } from "./mcp-focus-work.js"
import { GET_TASK_HISTORY_TOOL } from "./mcp-task-history.js"
import { GET_TASK_TOOL } from "./mcp-task.js"
import { SESSION_PROPERTY } from "./mcp-session.js"
import {
  TASK_CREATE_ARGUMENT_SCHEMA,
  TASK_CREATE_DESCRIPTION,
} from "./task-create-argument.js"
import { HANDOFF_CREATE_SCHEMA } from "./task-handoff-argument.js"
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
    description: "List tasks (omits audit-plans unless chain/includeAll).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string" },
        status: { type: "string", description: ALL_TASK_STATUSES.join("|") },
        effectiveStatus: { type: "string", description: EFFECTIVE_TASK_STATUSES.join("|") },
        chain: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        handoffTo: { type: "string", enum: [...HANDOFF_ACTORS] },
        host: { type: "string" },
        includeAll: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "list_ready_tasks",
    description: "List ready open unclaimed tasks.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string" },
        chain: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        host: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  GET_TASK_TOOL,
  GET_TASK_HISTORY_TOOL,
  {
    name: "list_incidents",
    description: "List incident summaries.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string" },
        status: { type: "string", description: "open, investigating, mitigated, resolved" },
        tags: { type: "array", items: { type: "string" } },
        triage: {
          type: "boolean",
          description: "Include read-only triage signals.",
        },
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
        leaseMinutes: { type: "number" },
        ignoreHandoff: { type: "boolean" },
        parallel: { type: "boolean", description: "Claim beside an ongoing conflicting task, only after the user has agreed." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "release_task",
    description: "Release claimed task (optional handoff).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        force: { type: "boolean" },
        handoff: HANDOFF_CREATE_SCHEMA,
        note: { type: "string" },
        status: { type: "string", enum: ["backlog", "open", "blocked"] },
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
    description: "Close a task (completed checks verification unless force=true).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        resolution: { type: "string", enum: [...TASK_RESOLUTIONS] },
        force: { type: "boolean" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "report_incident",
    description: "Report an incident.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        title: { type: "string" },
        project: { type: "string" },
        severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
        evidence: { type: "string" },
        tags: TAG_LIST_SCHEMA,
      },
      required: ["title", "project"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "update_incident",
    description: "Update incident status, rootCause, tags, or linkTask.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        status: { type: "string", enum: ["open", "investigating", "mitigated", "resolved"] },
        rootCause: { type: "string" },
        linkTask: { type: "string" },
        tags: { ...TAG_LIST_SCHEMA, description: "[] clears." },
        addTags: TAG_LIST_SCHEMA,
        removeTags: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "add_memory",
    description: "Store immutable retrospective memory.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string" },
        title: { type: "string" },
        kind: { type: "string", enum: [...MEMORY_KINDS] },
        date: { type: "string" },
        tags: TAG_LIST_SCHEMA,
        id: { type: "string" },
        supersedes: { type: "array", items: { type: "string" } },
      },
      required: ["body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "list_memories",
    description: "List active memories.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...MEMORY_KINDS] },
        tags: { type: "array", items: { type: "string" } },
        since: { type: "string" },
        until: { type: "string" },
        supersedes: { type: "string" },
        includeSuperseded: { type: "boolean" },
        limit: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_memory",
    description: "Read one memory.",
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
    description: "Search active memories.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: [...MEMORY_KINDS] },
        tags: { type: "array", items: { type: "string" } },
        since: { type: "string" },
        until: { type: "string" },
        includeSuperseded: { type: "boolean" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
] as const
