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
    description:
      "List tasks as compact summaries (id, title, status, project, chain, blockedBy, claim, verification counts). Never carries the body or the notes - call get_task for the full record.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string", description: "Reqcoon project id the tasks belong to." },
        status: { type: "string", description: `One task status: ${ALL_TASK_STATUSES.join(", ")}.` },
        chain: { type: "string", description: "Chain label of a multi-step group of tasks." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "list_ready_tasks",
    description:
      "List the tasks that can be worked on right now: open, unclaimed and with every predecessor resolved. Compact summaries only.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string", description: "Reqcoon project id the tasks belong to." },
        chain: { type: "string", description: "Chain label of a multi-step group of tasks." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  GET_TASK_TOOL,
  GET_TASK_HISTORY_TOOL,
  {
    name: "list_incidents",
    description:
      "List incidents as compact summaries (id, title, severity, status, project, remediation tasks). Never carries the evidence or the root cause - call get_incident for the full record.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        project: { type: "string", description: "Reqcoon project id the incidents belong to." },
        status: { type: "string", description: "One incident status: open, investigating, mitigated, resolved." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_incident",
    description:
      "Read one incident in full: the title, severity, status, project, evidence, root cause, remediation tasks, linked requests and commits.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string", description: "The incident id, e.g. inc:2026-12-21-example." },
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
    description:
      "Claim a task for a session: the lease holds the task until it runs out, and the fencing token rejects the writes of a stale holder.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string", description: "The task id to claim." },
        worktree: { type: "string", description: "The worktree the work happens in." },
        branch: { type: "string", description: "The branch the work happens on." },
        leaseMinutes: { type: "number", description: "The lifetime of the lease in minutes (default 30)." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "release_task",
    description: "Give a claimed task back, so that another session can pick it up.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string", description: "The task id to release." },
        force: { type: "boolean", description: "Release the claim even when another session holds it." },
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
        id: { type: "string", description: "The task id to update." },
        ...TASK_UPDATE_ARGUMENT_SCHEMA.properties,
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "close_task",
    description:
      "Close a task. A task closed as completed may not carry a check that is still pending or failed - use force to close it anyway.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string", description: "The task id to close." },
        resolution: {
          type: "string",
          enum: [...TASK_RESOLUTIONS],
          description: "How the work ended (default: completed).",
        },
        force: { type: "boolean", description: "Close the task even with open checks." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "report_incident",
    description: "Report an incident: a problem under investigation, with its severity and its evidence.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        title: { type: "string", description: "Concise headline of the incident." },
        project: { type: "string", description: "Reqcoon project id the incident belongs to." },
        severity: {
          type: "string",
          enum: ["low", "medium", "high", "critical"],
          description: "The severity (default: medium).",
        },
        evidence: { type: "string", description: "What was observed - the log, the error, the failing command." },
      },
      required: ["title", "project"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "update_incident",
    description:
      "Update an incident: move it to investigating, mitigated or resolved, record the root cause, or name the task that remediates it.",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string", description: "The incident id to update." },
        status: { type: "string", enum: ["open", "investigating", "mitigated", "resolved"] },
        rootCause: { type: "string", description: "What caused the incident." },
        linkTask: { type: "string", description: "The id of the task that remediates the incident." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "add_memory",
    description:
      "Store a memory: what was learned, with its reason. A memory is created once and never rewritten - a wrong memory is superseded by a new one that names it.",
    inputSchema: {
      type: "object",
      properties: {
        body: {
          type: "string",
          description: "The Markdown of the memory, stored verbatim. The title and the tags are read out of it.",
        },
        title: { type: "string", description: "The headline of the memory. Read out of the body when it is not given." },
        date: { type: "string", description: "The day the memory was written (YYYY-MM-DD). Today when it is not given." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "The tags that make the memory findable.",
        },
        id: { type: "string", description: "The id of the memory. Derived from the title and the date when it is not given." },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "The ids of the memories this one supersedes.",
        },
      },
      required: ["body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "list_memories",
    description:
      "List the memories as compact summaries (id, title, date, tags, an excerpt). The body of a memory is not carried - call get_memory for that.",
    inputSchema: {
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Every tag of the filter has to be on the memory.",
        },
        since: { type: "string", description: "The lower bound of the date (YYYY-MM-DD), inclusive." },
        until: { type: "string", description: "The upper bound of the date (YYYY-MM-DD), inclusive." },
        supersedes: { type: "string", description: "Only the memories that supersede this id." },
        limit: { type: "number", description: "The maximum number of memories to carry." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_memory",
    description: "Read one memory in full: its metadata and its Markdown, verbatim.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id of the memory." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "search_memories",
    description:
      "Search the memories for a text: the title, the tags and the body are searched. The result carries the summaries, not the bodies.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The text to look for." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Every tag of the filter has to be on the memory.",
        },
        since: { type: "string", description: "The lower bound of the date (YYYY-MM-DD), inclusive." },
        until: { type: "string", description: "The upper bound of the date (YYYY-MM-DD), inclusive." },
        limit: { type: "number", description: "The maximum number of memories to carry." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
] as const
