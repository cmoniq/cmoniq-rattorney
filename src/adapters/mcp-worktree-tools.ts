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
  description:
    "Create the worktree of a session and name it: the path, the branch and the session that owns it. " +
    "The call is idempotent - a worktree that exists already is returned as it is. " +
    "A repository that does not declare the discipline of the worktree (.rattorney/worktree.json) " +
    "gets no worktree, and the answer says why.",
  inputSchema: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      cwd: {
        type: "string",
        description:
          "Optional directory inside the repository to create the worktree for. " +
          "Defaults to the session's recorded checkout, then the MCP server's working directory.",
      },
      from: {
        type: "string",
        description: "The revision the branch of the worktree starts at. The default is the head of the checkout.",
      },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
} as const
