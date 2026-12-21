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
    "Record your structured four-ears reading of the current message (facts, optional self-disclosure/mood, plus 1..n requests with required requested-action and expected-result — or chat shortcut for non-tasks) and decisions on earlier open requests.",
  clarify_request:
    "Record one or more blocking clarification questions awaiting the user's answer on a request.",
  validate_request:
    'Record your validation of a request against its expected-result before answering, including observed evidence. Example: {"request": "<id>", "verdict": "completed", "expected-result": "…", "evidence": "<what you observed>"}',
  list_session_requests:
    "Read the messages of a session: the full text of the governing message. Each CLI flag adds a part - fields (index, origin, IDE, fields), sources (the fields with their sources), reading (message reading and requests), history (the earlier messages of origin user or unknown), all-origins (the program messages from the first message shown on), full (every part).",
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
    "requested-action": {
      type: "string",
      minLength: 1,
      description: "Appeal ear (required): concrete action the user is asking you to take for this deliverable.",
    },
    "expected-result": {
      type: "string",
      minLength: 1,
      description: "Appeal ear (required): verifiable outcome or state that holds when this deliverable is done.",
    },
    "higher-goal": {
      type: "string",
      description:
        "Broader purpose or intent behind this deliverable beyond the immediate step (optional; omit when unclear).",
    },
    continues: {
      type: "string",
      description: "Request id of an earlier open request this entry continues or refines after clarification.",
    },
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
      description:
        'Optional ambiguity spotted in this request. Use verdict "blocking" only when you must ask the user before acting; otherwise "unimportant".',
      properties: {
        text: { type: "string", description: "What is ambiguous or underspecified." },
        verdict: {
          type: "string",
          enum: ["blocking", "unimportant"],
          description: '"blocking" halts work until clarified via clarify_request; "unimportant" lets work proceed.',
        },
      },
      required: ["text", "verdict"],
      additionalProperties: false,
    },
  }
}

/** The item of a mood: a target and a sentiment. */
const MOOD_ITEM_SCHEMA = {
  type: "object",
  properties: {
    target: { type: "string", description: "What or who the sentiment is directed at." },
    sentiment: {
      type: "string",
      description: 'Specific observed sentiment (e.g. "frustrated", "urgent", "pleased"); omit generic "neutral" filler.',
    },
  },
  required: ["target", "sentiment"],
  additionalProperties: false,
} as const

/** The item of a decision: the request and the kind of its end. */
const DECISION_ITEM_SCHEMA = {
  type: "object",
  properties: {
    request: { type: "string", description: "Request id of the earlier open request being settled." },
    kind: { type: "string", enum: ["accepted", "superseded"], description: "How the earlier request ends." },
  },
  required: ["request", "kind"],
  additionalProperties: false,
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
              'Factual ear: one string of prose stating what the message says, not a list or an object. Example: "Simon approves Q1 to Q3 and asks for notes on the tasks."',
          },
          "self-disclosure": {
            type: "string",
            description:
              'Self-disclosure ear (optional, human prompts only — refused on origin "program"): what the message reveals about the user\'s state, priorities, or constraints. Omit when nothing is revealed — do not write filler like "None."',
          },
          mood: {
            type: "array",
            description:
              'Relationship/mood ear (optional, human prompts only — refused on origin "program"): observed non-neutral sentiments as {"target", "sentiment"} pairs. Omit when tone is matter-of-fact — do not record "neutral" filler.',
            items: MOOD_ITEM_SCHEMA,
          },
          chat: {
            type: "string",
            description:
              'One-line note when the message raises no work at all (pure question, read-only lookup, or chat), e.g. "no task - read-only". Omit when raising requests.',
          },
          requests: {
            type: "array",
            description:
              "One entry per distinct task or deliverable — never merge two tasks with 'then' or 'and also' into a single entry. Each entry requires non-empty requested-action and expected-result.",
            items: {
              type: "object",
              properties: requestItemProperties(features),
              required: ["requested-action", "expected-result"],
              additionalProperties: false,
            },
          },
          decisions: {
            type: "array",
            description: "Explicit decisions concluding earlier open requests in this session.",
            items: DECISION_ITEM_SCHEMA,
          },
        },
        additionalProperties: false,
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
