/**
 * The arguments of the request tools - the face of the contract with an agent.
 *
 * The schema is data, not logic: it belongs to the tools that carry it and not to the face
 * that serves them. Both faces - the native tools of the OpenCode adapter and the tools of
 * the MCP server - declare the same arguments, so the schema lives here and neither face
 * holds its own.
 */
import {
  BLOCKED_PATH_MAX_LENGTH,
  HOLD_ANSWER_MAX_LENGTH,
  HOLD_OPERATION_MAX_LENGTH,
  REQUIREMENT_ID_RULE,
  TITLE_RULE,
} from "../core/input-patterns.js"
import { NO_REPLY_AFTER_HOURS_MAX, NO_REPLY_AFTER_HOURS_MIN, NO_REPLY_REASON_MAX_LENGTH } from "../core/no-reply-default.js"
import type { FeaturesConfig } from "../charter/features.js"
import { MESSAGE_VIEW_OPTIONS } from "../core/message-view.js"

/** The names of the request tools - the face of the contract with an agent. */
export const REQUEST_TOOL_NAMES = [
  "read_request",
  "clarify_request",
  "validate_request",
  "add_request_hold",
  "lift_request_hold",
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
}

/** The descriptions of the request tools - one text per tool, for every face. */
export const REQUEST_TOOL_DESCRIPTIONS: Record<RequestToolName, string> = {
  read_request:
    "Record non-overlapping four-ears reading (no duplicate info across ears; keep concise) and decisions on earlier open requests.",
  clarify_request:
    "Ask blocking question(s). Stops all changes of the message unless blockedPaths scopes independent work.",
  validate_request:
    'Validate one request or batch multiple via validations: [{"request","verdict","evidence"}]. Omit expected-result unless refining it.',
  add_request_hold: "Record an open request hold (fact awaiting developer answer; never a write gate).",
  lift_request_hold: "Lift an open request hold with developer answer and verified provenance.",
  list_session_requests:
    "Read session messages (governing message by default; boolean flags add fields/sources/reading/history/all-origins/full).",
  get_request_thread: "Read a request and its continuation chain.",
  list_open_requests: "List open requests (all sessions or one session).",
  close_requests: "Conclude open requests as accepted or superseded.",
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
      description: "Short headline (<=65 chars).",
    },
    "requested-action": {
      type: "string",
      minLength: 1,
      description: "Concrete work step (WHAT to do; concise).",
    },
    "expected-result": {
      type: "string",
      minLength: 1,
      description: "Verifiable end state (HOW to verify; distinct from requested-action).",
    },
    "higher-goal": {
      type: "string",
      description: "Optional broader WHY beyond expected-result.",
    },
    continues: {
      type: "string",
      description: 'Prior request id continued here (set on bare replies like "1A").',
    },
    ...(features?.tasks !== false
      ? {
          taskId: {
            type: ["string", "null"],
            description: "Task id (omit to inherit single claimed task; null opts out).",
          },
        }
      : {}),
    ...(features?.incidents !== false
      ? {
          incidentId: {
            type: "string",
            description: "Linked incident id.",
          },
        }
      : {}),
    ...(features?.reqcoonLookup !== false
      ? {
          requirements: {
            type: "array",
            description: 'Governing requirement ids only, e.g. ["SRQ-RAT-140"].',
            items: {
              type: "string",
              pattern: REQUIREMENT_ID_RULE.source,
            },
          },
          concepts: {
            type: "array",
            description: 'Governing workspace ontology concept ids, e.g. ["landing"].',
            items: { type: "string" },
          },
        }
      : {}),
    ambiguity: {
      type: "object",
      description:
        '"blocking" stops all changes of the message unless blockedPaths scopes independent work.',
      properties: {
        text: { type: "string" },
        verdict: { type: "string", enum: ["blocking", "unimportant"] },
        blockedPaths: BLOCKED_PATHS_SCHEMA,
      },
      required: ["text", "verdict"],
      additionalProperties: false,
    },
    holds: {
      type: "array",
      description: 'Operations waiting on developer answer (e.g. ["run the migration"]). Fact, not a gate.',
      items: {
        type: "string",
        minLength: 1,
        maxLength: HOLD_OPERATION_MAX_LENGTH,
      },
    },
  }
}

/** Optional repo-relative path scope for blocking ambiguities and questions (`SRQ-RAT-002`, `SRQ-RAT-052`). */
const BLOCKED_PATHS_SCHEMA = {
  type: "array",
  minItems: 1,
  description: "Blocked paths.",
  items: { type: "string", minLength: 1, maxLength: BLOCKED_PATH_MAX_LENGTH },
} as const

/** The item of a mood: a target and a sentiment. */
const MOOD_ITEM_SCHEMA = {
  type: "object",
  properties: {
    target: { type: "string" },
    sentiment: {
      type: "string",
      description: 'Short attitude label (e.g. "frustrated", "emphatic"); never "neutral" or "wants ...".',
    },
  },
  required: ["target", "sentiment"],
  additionalProperties: false,
} as const

/** The item of a decision: the request and the kind of its end. */
const DECISION_ITEM_SCHEMA = {
  type: "object",
  properties: {
    request: { type: "string" },
    kind: { type: "string", enum: ["accepted", "superseded"] },
  },
  required: ["request", "kind"],
  additionalProperties: false,
} as const

/** One reading-time hold lift (`SRQ-RAT-226`). */
const LIFT_HOLD_ITEM_SCHEMA = {
  type: "object",
  properties: {
    request: { type: "string" },
    operation: { type: "string", minLength: 1, maxLength: HOLD_OPERATION_MAX_LENGTH },
    answer: { type: "string", minLength: 1, maxLength: HOLD_ANSWER_MAX_LENGTH },
  },
  required: ["request", "operation", "answer"],
  additionalProperties: false,
} as const

/** Opt-in passive dead-man switch schema (`SRQ-RAT-217`). */
const ON_NO_REPLY_SCHEMA = {
  type: "object",
  description: "Passive no-reply default.",
  properties: {
    kind: { type: "string", enum: ["accepted", "superseded"] },
    reason: { type: "string", maxLength: NO_REPLY_REASON_MAX_LENGTH },
    onSessionEnd: { type: "boolean" },
    afterHours: { type: "integer", minimum: NO_REPLY_AFTER_HOURS_MIN, maximum: NO_REPLY_AFTER_HOURS_MAX },
  },
  required: ["kind", "reason"],
  additionalProperties: false,
} as const

/** Compact batch-item pointer avoiding duplicate inline `ON_NO_REPLY_SCHEMA` bytes. */
const ON_NO_REPLY_BATCH_REF = {
  type: "object",
  description: "Same as onNoReply.",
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
            description: "Optional when IDE hooks are active; pass only if no open record exists.",
          },
          facts: {
            type: "string",
            description: "Optional objective state/constraints (never restate requests or option checklists).",
          },
          "self-disclosure": {
            type: "string",
            description: 'Optional (human only; refused on "program"): speaker values/priorities, never filler or "wants ...".',
          },
          mood: {
            type: "array",
            description: 'Optional (human prompts only; refused on origin "program"): non-neutral tone; omit when matter-of-fact.',
            items: MOOD_ITEM_SCHEMA,
          },
          chat: {
            type: "string",
            description: 'One-line note for pure chat/read-only turns (e.g. "no task - read-only"); omit when raising requests.',
          },
          requests: {
            type: "array",
            description: "One entry per deliverable — never merge two tasks into one entry.",
            items: {
              type: "object",
              properties: requestItemProperties(features),
              required: ["requested-action", "expected-result"],
              additionalProperties: false,
            },
          },
          decisions: {
            type: "array",
            description: "Decisions concluding earlier open requests.",
            items: DECISION_ITEM_SCHEMA,
          },
          liftHolds: {
            type: "array",
            description: 'Open holds lifted by the governing message (refused on origin "program").',
            items: LIFT_HOLD_ITEM_SCHEMA,
          },
          focus: {
            type: "object",
            description:
              "Optional session focus applied atomically with raised requests (profile, abilities, or none: true for trivial edits). If you already know which project you will change, name it as `target:<name>`.",
            properties: {
              profile: { type: "string", description: "Named focus profile from the ability catalog." },
              abilities: { type: "array", items: { type: "string" }, description: "Abilities as `<kind>:<id>` (e.g. `target:<project>`, `domain:<craft>`)." },
              none: { type: "boolean", description: "True for trivial edits needing no optional craft domain or skill." },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      }
    case "clarify_request":
      return {
        type: "object",
        properties: {
          request: { type: "string" },
          questions: { type: "array", items: { type: "string" } },
          blockedPaths: BLOCKED_PATHS_SCHEMA,
          onNoReply: ON_NO_REPLY_SCHEMA,
        },
        additionalProperties: false,
      }
    case "validate_request":
      return {
        type: "object",
        properties: {
          request: { type: "string" },
          "expected-result": { type: "string", description: "Optional; omit unless refining the recorded expected-result." },
          evidence: { type: "string", description: "Observed verification evidence." },
          verdict: { type: "string", enum: ["completed", "judgement-needed"] },
          onNoReply: ON_NO_REPLY_SCHEMA,
          validations: {
            type: "array",
            minItems: 1,
            description: "Batch form: validate multiple requests in one call.",
            items: {
              type: "object",
              properties: {
                request: { type: "string" },
                "expected-result": { type: "string" },
                evidence: { type: "string" },
                verdict: { type: "string", enum: ["completed", "judgement-needed"] },
                onNoReply: ON_NO_REPLY_BATCH_REF,
              },
              required: ["request", "verdict"],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      }
    case "add_request_hold":
      return {
        type: "object",
        properties: {
          request: { type: "string", description: "Target request id (defaults to single open request)." },
          operation: { type: "string", minLength: 1, maxLength: HOLD_OPERATION_MAX_LENGTH, description: "Held operation." },
        },
        required: ["operation"],
        additionalProperties: false,
      }
    case "lift_request_hold":
      return {
        type: "object",
        properties: {
          request: { type: "string", description: "Target request id (cross-session allowed)." },
          operation: { type: "string", minLength: 1, maxLength: HOLD_OPERATION_MAX_LENGTH },
          answer: { type: "string", minLength: 1, maxLength: HOLD_ANSWER_MAX_LENGTH },
          messageId: { type: "string", description: "Non-program message id (default: governing message)." },
          approvalId: { type: "string", description: "Decision-note approvalId (mutually exclusive with messageId)." },
          taskId: { type: "string", description: "Task id for approvalId (default: request taskId)." },
        },
        required: ["request", "operation", "answer"],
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
        properties: {
          session: { type: "string" },
          triage: {
            type: "boolean",
            description: "Include read-only staleness signals.",
          },
        },
        additionalProperties: false,
      }
    case "close_requests":
      return {
        type: "object",
        properties: {
          decisions: {
            type: "array",
            items: DECISION_ITEM_SCHEMA,
          },
          requestIds: { type: "array", items: { type: "string" } },
          kind: { type: "string", enum: ["accepted", "superseded"], description: "Default: accepted." },
          reason: { type: "string" },
        },
        additionalProperties: false,
      }
  }
}
