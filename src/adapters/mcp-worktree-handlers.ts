import { readWorktreeFacts } from "../hooks/git.js"
import { createSessionWorktree } from "../worktree/create-session-worktree.js"
import { jsonResult, textResult } from "./mcp-results.js"
import { resolveSession } from "./mcp-session.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

/**
 * The worktree of the session of the call.
 *
 * The worktree of a session belongs to rattorney: the call creates it through the module of the
 * lifecycle call (`createSessionWorktree`) and names it - the path, the branch and the session
 * that owns it. The recording of a message creates it as well; both calls go through the same
 * module, so there is one mechanism and not two.
 */
async function runCreateSessionWorktree(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const session = await resolveSession(args, deps)
  const facts = readWorktreeFacts(process.cwd())
  if (!facts) {
    return textResult(
      `The directory ${process.cwd()} is not a repository - no worktree of the session ${session} can be created there.`,
    )
  }
  const from = typeof args.from === "string" && args.from.trim() !== "" ? args.from.trim() : undefined
  const worktree = createSessionWorktree({
    repoRoot: facts.repoRoot,
    sessionId: session,
    ...(from === undefined ? {} : { from }),
  })
  return jsonResult({
    session: worktree.session,
    path: worktree.path,
    branch: worktree.branch,
    created: worktree.created,
    declared: worktree.declared,
    ...(worktree.reason === undefined ? {} : { reason: worktree.reason }),
  })
}

/** The handlers of the worktree tools of the MCP server. */
export const WORKTREE_TOOL_HANDLERS: Record<
  string,
  (args: Record<string, unknown>, deps: RattorneyMcpDeps) => Promise<JsonRpcResponse["result"]>
> = {
  create_session_worktree: runCreateSessionWorktree,
}
