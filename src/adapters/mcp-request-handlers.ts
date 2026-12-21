import { existsSync } from "node:fs"
import { mergeFeatures } from "../charter/features.js"
import { RequestContractEngine } from "../core/engine.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { governingOf } from "../core/target-record.js"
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
  if (!repo || !existsSync(repo) || repo === deps.repoRoot) return deps
  return {
    ...deps,
    engine: engineOf(deps, repo),
    repoRoot: repo,
    ...(deps.ensureSessionWorktree ? { ensureSessionWorktree: sessionWorktreeNoteFor(repo) } : {}),
  }
}

/**
 * Resolve the workspace checkout recorded on the session's governing (or latest) message.
 *
 * When a global stdio MCP server starts from an unrelated directory (such as a desktop IDE
 * launching `rattorney mcp` from `~/Downloads`) and the store is online, the offline outbox
 * has no pending entry to locate the checkout. Falling back to the `repo` stamped by the IDE
 * hook on the session's stored message keeps requirement prefix validation, the SRQ-RAT-187/188
 * requirement gate, and worktree resolution aligned with the actual workspace.
 */
async function sessionRepoFromStore(
  deps: RattorneyMcpDeps,
  session: string,
  requestId: string | undefined,
): Promise<string | undefined> {
  try {
    if (requestId) {
      const byRequest = await deps.store.findMessageByRequestId(requestId)
      if (byRequest?.repo && existsSync(byRequest.repo)) return byRequest.repo
    }
    if (!session) return undefined
    const records = await deps.store.listMessagesBySession(session)
    const governing = governingOf(records)
    if (governing?.repo && existsSync(governing.repo)) return governing.repo
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const candidate = records[i]?.repo
      if (candidate && existsSync(candidate)) return candidate
    }
    return undefined
  } catch {
    // Store unreachable: let the tool call handle fail-open behavior with the existing deps.
    return undefined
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
 * Whether `recordRepo` from the store should replace `currentRepoRoot` for an MCP call.
 *
 * - Without `currentRepoRoot` (e.g. an in-memory unit test), never adopt a filesystem repo.
 * - When `currentRepoRoot` is not a git checkout (e.g. `~/Downloads`), always adopt `recordRepo`.
 * - When both are git checkouts of the SAME repository (e.g. a session migrated from primary to
 *   a linked worktree while the MCP server already runs in the worktree), keep `currentRepoRoot`.
 * - When they belong to DIFFERENT repositories, adopt `recordRepo` so cross-repo MCP calls use
 *   the workspace of the session.
 */
function shouldAdoptSessionRepo(currentRepoRoot: string | undefined, recordRepo: string): boolean {
  if (!currentRepoRoot) return false
  if (currentRepoRoot === recordRepo) return false
  const currentFacts = readWorktreeFacts(currentRepoRoot)
  if (!currentFacts) return true
  const recordFacts = readWorktreeFacts(recordRepo)
  if (!recordFacts) return false
  return currentFacts.repoCommon !== recordFacts.repoCommon
}

/**
 * Bind an MCP request call to the checkout that owns the session or request.
 *
 * When a global MCP server starts outside the session's workspace (e.g. a desktop IDE
 * launching `rattorney mcp` from a non-repo directory), IDE hooks write into the workspace's
 * checkout locker (offline) or stamp `record.repo` in the store (online). Routing the call
 * to that checkout keeps readings, validations, requirement lookups, and contract publication
 * aligned with the hooks in both modes.
 */
export async function withMcpSessionCheckout<T>(
  deps: RattorneyMcpDeps,
  session: string,
  requestId: string | undefined,
  fn: (scopedDeps: RattorneyMcpDeps) => Promise<T>,
): Promise<T> {
  if (deps.store instanceof CachedStoreBase) {
    const located: LocatedCheckout | undefined =
      (requestId ? deps.store.findRequestCheckout(requestId) : undefined) ??
      deps.store.findSessionCheckout(session)
    if (located) {
      const storeRepo = located.repo
        ? undefined
        : await sessionRepoFromStore(deps, session, requestId)
      const repo =
        located.repo ??
        (storeRepo && shouldAdoptSessionRepo(deps.repoRoot, storeRepo) ? storeRepo : undefined)
      const scopedDeps = scopeDepsToRepo(deps, repo)
      return runInCheckoutKey(located.checkoutKey, () => fn(scopedDeps))
    }
  }
  const storeRepo = await sessionRepoFromStore(deps, session, requestId)
  const repo =
    storeRepo && shouldAdoptSessionRepo(deps.repoRoot, storeRepo) ? storeRepo : undefined
  return fn(scopeDepsToRepo(deps, repo))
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
