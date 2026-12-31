import {
  requestToolSchema,
  REQUEST_TOOL_DESCRIPTIONS,
  SESSION_PROPERTY,
  type RequestToolName,
} from "./request-tool-core.js"

/**
 * The request-contract tools of the MCP server, with the schemas the OpenCode adapter
 * registers. The split rule is part of the schema, not only of the prompt: a model that
 * reads the tool list has to learn that one entry means one deliverable.
 *
 * The schemas are the schemas of the core - the face of the contract with an agent is one
 * face, and the server adds the session to the tools that work on the session of the call.
 */

/** The schema of a tool of the server: the schema of the core and the session of the call. */
function schemaOf(name: RequestToolName): Record<string, unknown> {
  const schema = requestToolSchema(name)
  const properties = (schema.properties ?? {}) as Record<string, unknown>
  if (name === "list_session_requests" || name === "list_open_requests") return schema
  return { ...schema, properties: { session: SESSION_PROPERTY, ...properties } }
}

/** The tools that change the contract state of a session - the state travels after them. */
const MUTATING = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const

/** The tools that only read. */
const READING = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const

export const REQUEST_TOOL_DEFINITIONS = [
  {
    name: "read_request",
    description: REQUEST_TOOL_DESCRIPTIONS.read_request,
    inputSchema: schemaOf("read_request"),
    annotations: MUTATING,
  },
  {
    name: "clarify_request",
    description: REQUEST_TOOL_DESCRIPTIONS.clarify_request,
    inputSchema: schemaOf("clarify_request"),
    annotations: MUTATING,
  },
  {
    name: "validate_request",
    description: REQUEST_TOOL_DESCRIPTIONS.validate_request,
    inputSchema: schemaOf("validate_request"),
    annotations: MUTATING,
  },
  {
    name: "add_request_hold",
    description: REQUEST_TOOL_DESCRIPTIONS.add_request_hold,
    inputSchema: schemaOf("add_request_hold"),
    annotations: MUTATING,
  },
  {
    name: "lift_request_hold",
    description: REQUEST_TOOL_DESCRIPTIONS.lift_request_hold,
    inputSchema: schemaOf("lift_request_hold"),
    annotations: MUTATING,
  },
  {
    name: "list_session_requests",
    description: REQUEST_TOOL_DESCRIPTIONS.list_session_requests,
    inputSchema: schemaOf("list_session_requests"),
    annotations: READING,
  },
  {
    name: "get_request_thread",
    description: REQUEST_TOOL_DESCRIPTIONS.get_request_thread,
    inputSchema: schemaOf("get_request_thread"),
    annotations: READING,
  },
  {
    name: "list_open_requests",
    description: REQUEST_TOOL_DESCRIPTIONS.list_open_requests,
    inputSchema: schemaOf("list_open_requests"),
    annotations: READING,
  },
  {
    name: "close_requests",
    description: REQUEST_TOOL_DESCRIPTIONS.close_requests,
    inputSchema: schemaOf("close_requests"),
    annotations: MUTATING,
  },
] as const
