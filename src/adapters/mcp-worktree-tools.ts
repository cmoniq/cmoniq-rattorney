import { SESSION_PROPERTY } from "./mcp-session.js"

/**
 * The worktree tool of the MCP server.
 *
 * The worktree of a session belongs to rattorney: the tool creates it through the module of the
 * lifecycle call (`createSessionWorktree`) and names it. The recording of a message creates it
 * as well - both calls go through the same module, so there is one mechanism and not two.
 */
export const CREATE_SESSION_WORKTREE_TOOL = {
  name: "create_session_worktree",
  description: "Idempotently create and return the session worktree (requires .rattorney/worktree.json).",
  inputSchema: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      cwd: { type: "string", description: "Optional repo directory." },
      from: { type: "string", description: "Base revision (default HEAD)." },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
} as const
