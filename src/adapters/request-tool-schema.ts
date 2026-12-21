/**
 * The arguments of the request tools - the face of the contract with an agent.
 *
 * The schema is data, not logic: it belongs to the tools that carry it and not to the face
 * that serves them. Both faces - the native tools of the OpenCode adapter and the tools of
 * the MCP server - declare the same arguments, so the schema lives here and neither face
 * holds its own.
 */
import { REQUIREMENT_ID_RULE, TITLE_RULE } from "../core/input-patterns.js"
import type { FeaturesConfig } from "../charter/features.js"
import { MESSAGE_VIEW_OPTIONS } from "../core/message-view.js"

/** The names of the request tools - the face of the contract with an agent. */
export const REQUEST_TOOL_NAMES = [
  "read_request",
  "clarify_request",
  "validate_request",
  "list_session_requests",
  "get_request_thread",
  "list_open_requests",
  "close_requests",
] as const

/** The name of a request tool. */
export type RequestToolName = (typeof REQUEST_TOOL_NAMES)[number]

/**
 * The session property of the tool schemas.
 *
 * Every tool of the contract works on the session of the conversation. A face that knows the
 * session itself (the OpenCode adapter) reads it from the context of the call; a face that
 * does not (the MCP server) reads it from the argument, from the environment or from the
 * workspace it runs in.
 */
export const SESSION_PROPERTY = {
  type: "string",
  description:
    "Session id of the conversation (for example, Antigravity's Conversation ID, or the id of the OpenCode session). Pass it so the call lands in the session that the IDE hooks gate; a listing without it names every session.",
}

/** The descriptions of the request tools - one text per tool, for every face. */
export const REQUEST_TOOL_DESCRIPTIONS: Record<RequestToolName, string> = {
  read_request:
    "Record your structured reading of the current message (message fields + 1..n requests, or chat shortcut for non-tasks) and decisions on earlier open requests.",
  clarify_request:
    "Record one or more blocking clarification questions awaiting the user's answer on a request.",
  validate_request:
    'Record your validation of a request against its expected-result before answering, including observed evidence. Example: {"request": "<id>", "verdict": "completed", "expected-result": "…", "evidence": "<what you observed>"}',
  list_session_requests:
    "Read the messages of a session: the full text of the governing message. Each option adds a part - fields (index, origin, IDE, fields), sources (the fields with their sources), history (the earlier messages of origin user or unknown), all-origins (the program messages from the first message shown on), full (every part).",
  get_request_thread: "Read a request and its full continuation chain across messages/sessions.",
  list_open_requests: "List all in-progress requests across sessions (or for one session).",
  close_requests: "Bulk-conclude open requests across sessions as accepted or superseded.",
}

/** The schema of the arguments of a tool - the shape the interface declares. */
export type RequestToolSchema = Record<string, unknown>

/**
 * The properties of one request of a reading.
 *
 * The properties that belong to a feature that is off are not declared: a schema that
 * advertises an argument the installation does not have teaches the agent to use it.
 */
function requestItemProperties(features?: FeaturesConfig): Record<string, unknown> {
  return {
    title: {
      type: "string",
      maxLength: TITLE_RULE.maxLength,
      description:
        "Short explicit headline (<= 65 chars) for the status strip, e.g. 'Add native JSON elements to Reqcoon'",
    },
    "requested-action": { type: "string" },
    "expected-result": { type: "string" },
    "higher-goal": { type: "string" },
    continues: { type: "string" },
    ...(features?.tasks !== false
      ? {
          taskId: {
            type: ["string", "null"],
            description:
              "The task this request belongs to. null opts out of the auto-inheritance; omit it to inherit the single task this session holds.",
          },
        }
      : {}),
    ...(features?.incidents !== false
      ? {
          incidentId: {
            type: "string",
            description: "The incident this request belongs to.",
          },
        }
      : {}),
    ...(features?.reqcoonLookup !== false
      ? {
          requirements: {
            type: "array",
            description:
              'Requirement ids that govern this request, e.g. ["SRQ-RAT-140", "UC-RAT-001"]. Only the ones that really apply, never every hit of the search.',
            items: {
              type: "string",
              pattern: REQUIREMENT_ID_RULE.source,
            },
          },
          concepts: {
            type: "array",
            description:
              'Ids of the ontology concepts that govern this request, e.g. ["landing"]. The concepts the ontology of the workspace holds.',
            items: { type: "string" },
          },
        }
      : {}),
    ambiguity: {
      type: "object",
      properties: {
        text: { type: "string" },
        verdict: { type: "string", enum: ["blocking", "unimportant"] },
      },
      required: ["text", "verdict"],
    },
  }
}

/** The item of a mood: a target and a sentiment. */
const MOOD_ITEM_SCHEMA = {
  type: "object",
  properties: { target: { type: "string" }, sentiment: { type: "string" } },
  required: ["target", "sentiment"],
} as const

/** The item of a decision: the request and the kind of its end. */
const DECISION_ITEM_SCHEMA = {
  type: "object",
  properties: {
    request: { type: "string" },
    kind: { type: "string", enum: ["accepted", "superseded"] },
  },
  required: ["request", "kind"],
} as const

/**
 * The schemas of the request tools - the arguments of the contract.
 *
 * The schema is the face of the contract with the agent, so it lives here and not in the
 * adapter or in the server: a face that declares its own arguments is a face that drifts.
 */
export function requestToolSchema(name: RequestToolName, features?: FeaturesConfig): RequestToolSchema {
  switch (name) {
    case "read_request":
      return {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "The user message you are answering. Required when the session has no open record yet - the record is opened from it.",
          },
          facts: {
            type: "string",
            description:
              'One string of prose that states what the message says, not a list or an object. Example: "Simon approves Q1 to Q3 and asks for notes on the tasks."',
          },
          "self-disclosure": { type: "string" },
          mood: {
            type: "array",
            items: MOOD_ITEM_SCHEMA,
          },
          chat: { type: "string" },
          requests: {
            type: "array",
            description:
              "One entry per distinct task or deliverable — never merge two tasks with 'then' or 'and also' into a single entry.",
            items: {
              type: "object",
              properties: requestItemProperties(features),
            },
          },
          decisions: {
            type: "array",
            items: DECISION_ITEM_SCHEMA,
          },
        },
      }
    case "clarify_request":
      return {
        type: "object",
        properties: {
          request: { type: "string" },
          questions: {
            type: "array",
            items: { type: "string" },
            description: "One or more clarifying questions to ask the user.",
          },
          question: {
            type: "string",
            description: "Single clarifying question (convenience alias for questions: [question]).",
          },
        },
        additionalProperties: false,
      }
    case "validate_request":
      return {
        type: "object",
        properties: {
          request: { type: "string" },
          "expected-result": { type: "string" },
          evidence: { type: "string" },
          verdict: {
            type: "string",
            enum: ["completed", "judgement-needed"],
            description:
              '"completed" when expected-result is fulfilled and verified; "judgement-needed" when incomplete or user judgement is needed.',
          },
        },
        required: ["verdict"],
        additionalProperties: false,
      }
    case "list_session_requests":
      return {
        type: "object",
        properties: {
          session: { type: "string" },
          ...Object.fromEntries(MESSAGE_VIEW_OPTIONS.map((option) => [option, { type: "boolean" }])),
        },
        additionalProperties: false,
      }
    case "get_request_thread":
      return {
        type: "object",
        properties: { request: { type: "string" } },
        required: ["request"],
        additionalProperties: false,
      }
    case "list_open_requests":
      return {
        type: "object",
        properties: { session: { type: "string" } },
        additionalProperties: false,
      }
    case "close_requests":
      return {
        type: "object",
        properties: {
          decisions: {
            type: "array",
            description: "Per-request kind, for requests that end differently.",
            items: {
              type: "object",
              properties: {
                request: { type: "string" },
                kind: { type: "string", enum: ["accepted", "superseded"] },
              },
              required: ["request", "kind"],
            },
          },
          requestIds: {
            type: "array",
            items: { type: "string" },
            description: "Ids of the requests to conclude.",
          },
          ids: {
            type: "array",
            items: { type: "string" },
            description: "Convenience alias for requestIds.",
          },
          kind: {
            type: "string",
            enum: ["accepted", "superseded"],
            description: "How the listed requests end (default: accepted).",
          },
          reason: { type: "string" },
        },
        additionalProperties: false,
      }
  }
}
