import { mergeFeatures } from "../charter/features.js"
import { RequestContractEngine } from "../core/engine.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { CachedStoreBase } from "../store/offline/cached-base.js"
import { readWorktreeFacts } from "../hooks/git-context.js"
import { findSessionWorktree } from "../worktree/find-session-worktree.js"
import { runInCheckoutKey } from "../store/offline/checkout-context.js"
import type { LocatedCheckout } from "../store/offline/session-locator.js"
import { textResult } from "./mcp-results.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import {
  runRequestTool,
  sessionWorktreeNoteFor,
  type RequestToolHost,
  type RequestToolName,
} from "./request-tool-core.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

function scopeDepsToRepo(deps: RattorneyMcpDeps, repo: string | undefined): RattorneyMcpDeps {
  if (!repo || repo === deps.repoRoot) return deps
  return {
    ...deps,
    engine: engineOf(deps, repo),
    repoRoot: repo,
    ...(deps.ensureSessionWorktree ? { ensureSessionWorktree: sessionWorktreeNoteFor(repo) } : {}),
  }
}

/**
 * The engine of the call.
 *
 * The gate of the requirement context lives in the engine, and the engine needs the projects
 * of the workspace and the answers of reqcoon - a gate without them would refuse every
 * reading of a workspace that registers requirements.
 */
function engineOf(deps: RattorneyMcpDeps, root: string | undefined): RequestContractEngine {
  const features = mergeFeatures(deps.features)
  if (!features.reqcoonLookup || !root) return deps.engine
  return new RequestContractEngine(
    deps.store,
    deps.work,
    requirementProjectsFor(root),
    createRequirementLookup({ root }),
  )
}

/**
 * Bind an MCP request call to the offline checkout locker that owns the session or request.
 *
 * When a global MCP server starts outside the session's workspace (e.g. a desktop IDE
 * launching `rattorney mcp` from a non-repo directory), IDE hooks write into the workspace's
 * checkout locker. Routing the call to that locker keeps readings, validations, requirement
 * lookups, and contract publication aligned with the hooks.
 */
export async function withMcpSessionCheckout<T>(
  deps: RattorneyMcpDeps,
  session: string,
  requestId: string | undefined,
  fn: (scopedDeps: RattorneyMcpDeps) => Promise<T>,
): Promise<T> {
  if (!(deps.store instanceof CachedStoreBase)) return fn(deps)
  const located: LocatedCheckout | undefined =
    (requestId ? deps.store.findRequestCheckout(requestId) : undefined) ??
    deps.store.findSessionCheckout(session)
  if (!located) return fn(deps)
  const scopedDeps = scopeDepsToRepo(deps, located.repo)
  return runInCheckoutKey(located.checkoutKey, () => fn(scopedDeps))
}

/**
 * Open the record of the message the call answers.
 *
 * The MCP server is not the IDE: it does not hold the context of the session. The prompt of
 * the call is the message itself, and the record is opened from it.
 */
async function openRecordFromPrompt(
  session: string,
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : ""
  if (!prompt) {
    return {
      ok: false,
      message: `No open request record for session "${session}". Call read_request again with "prompt" set to the user message you are answering - the record is opened from it.`,
    }
  }
  await deps.engine.recordPrompt({
    session,
    prompt,
    ...(deps.repoRoot ? { repo: deps.repoRoot } : {}),
  })
  return { ok: true }
}

/** The host of the request tools: the server answers the failures of the store with a warning. */
function hostOf(
  deps: RattorneyMcpDeps,
  session: string,
  args: Record<string, unknown>,
): RequestToolHost {
  return {
    engine: engineOf(deps, deps.repoRoot),
    store: deps.store,
    session,
    repoRoot: deps.repoRoot,
    resolveRepoRoot: async (target) => {
      // The root of the checkout the server runs in. When the session owns a linked
      // worktree of this repository, bind the approval to that worktree rather than the
      // primary checkout where the MCP server started.
      if (!deps.repoRoot) return undefined
      try {
        const facts = readWorktreeFacts(deps.repoRoot)
        if (!facts) return undefined
        if (target) {
          const linked = findSessionWorktree(facts.repoRoot, target)
          if (linked) return linked.path
        }
        return facts.repoRoot
      } catch {
        return undefined
      }
    },
    recoverRecord: (target) => openRecordFromPrompt(target, args, deps),
    closeRequest: async (requestId, kind, reason) =>
      await withMcpSessionCheckout(deps, session, requestId, (scoped) =>
        scoped.engine.closeRequests({ requestIds: [requestId], kind, reason }),
      ),
    ensureSessionWorktree: deps.ensureSessionWorktree,
    features: mergeFeatures(deps.features),
    fail: (where, err) => {
      const message = err instanceof Error ? err.message : String(err)
      const notice = `[rattorney] WARNING (${where}, fail-open): ${message}`
      deps.warn?.(notice)
      return notice
    },
  }
}

/** Run one request tool of the server. */
export async function runMcpRequestTool(
  name: RequestToolName,
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
  session: string,
): Promise<JsonRpcResponse["result"]> {
  const text = await runRequestTool(name, args, hostOf(deps, session, args))
  return textResult(text)
}

/** The handler of a request tool: the session of the call is resolved by the server. */
export type McpRequestHandler = (
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
  session: string,
) => Promise<JsonRpcResponse["result"]>

export const REQUEST_TOOL_HANDLERS: Record<string, McpRequestHandler> = {
  read_request: (args, deps, session) => runMcpRequestTool("read_request", args, deps, session),
  clarify_request: (args, deps, session) => runMcpRequestTool("clarify_request", args, deps, session),
  validate_request: (args, deps, session) => runMcpRequestTool("validate_request", args, deps, session),
  list_session_requests: (args, deps, session) =>
    runMcpRequestTool("list_session_requests", args, deps, session),
  get_request_thread: (args, deps, session) => runMcpRequestTool("get_request_thread", args, deps, session),
  list_open_requests: (args, deps, session) => runMcpRequestTool("list_open_requests", args, deps, session),
  close_requests: (args, deps, session) => runMcpRequestTool("close_requests", args, deps, session),
}
