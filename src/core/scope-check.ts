import { isRequestInProgress, type MessageRecord } from "./model.js"
import { realPathOf } from "./real-path.js"
import { Store } from "../store/types.js"

export interface ScopeConflict {
  path: string
  session: string
  request: string
  /**
   * The real file behind the path - the path with its symlinks resolved. It is set when the
   * conflict is about the bytes of one file that two checkouts share.
   */
  realPath?: string
  /** True when the conflicting claim belongs to the same checkout rather than another worktree sharing bytes. */
  sameCheckout?: boolean
}

/**
 * A path another worktree of the same repository also touches.
 *
 * The files of two worktrees are separate, so such an overlap is not a clobber but a
 * conflict waiting for the merge - an advisory, never a block.
 */
export interface ScopeAdvisory extends ScopeConflict {
  /** Branch of the other worktree; `HEAD` when it is a detached worktree. */
  branch?: string
}

/** The result of the scope check: what blocks the write and what only advises about it. */
export interface ScopeCheckResult {
  /** Paths another session claims in the same checkout - these block the write. */
  hard: ScopeConflict[]
  /** Paths another worktree of the same repository also touches - these only advise. */
  advisory: ScopeAdvisory[]
}

/** Paths exempt from cross-session scope conflicts. */
export const SCOPE_EXEMPT_PREFIXES = ["07_agents_docs/requests/"]

function isExemptScopePath(path: string): boolean {
  return SCOPE_EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))
}

/** The paths a session wants to write, and the claims of the other sessions. */
export interface ScopeCheckParams {

  session: string
  repo: string
  /** Common git directory of the checkout - the key that groups the worktrees of one repository. */
  repoCommon?: string
  paths: string[]
  /** Branches whose worktrees claim nothing (no secret, no shared working directory). */
  isolatedBranches?: Set<string>

}

/**
 * Cross-session scope check (used by both the live plugin gate and the git `pre-commit` hook).
 *
 * Safe direction (D14): a path is refused only when ANOTHER session has an in-progress request
 * claiming it AND the current session has never touched it.
 *
 * Worktree awareness: two sessions in the same checkout share their files, so a claim of the
 * same checkout blocks the write. A claim from another worktree of the same repository
 * touches separate files - it only advises, so that parallel worktrees never deadlocked.
 *
 * Real-path awareness: the claim is keyed on the file behind the path, with the symlinks
 * resolved. Two checkouts that reach one file through a symlink - the shared results
 * directory is one - share the bytes, so such a claim blocks the write even across
 * worktrees; two files that merely carry the same name stay an advisory.
 */
export async function checkScopeOf(store: Store, params: ScopeCheckParams): Promise<ScopeCheckResult> {

  const isolated = params.isolatedBranches ?? new Set<string>()
  // Own session records supply every path this session already touched (including accepted ones).
  // Other sessions can only block via open/unconfirmed requests, so query `openOnly` instead of
  // loading every historical message of the repository.
  const byId = new Map<string, MessageRecord>()
  const [ownRecords, repoOpen, commonOpen] = await Promise.all([
    store.listMessagesBySession(params.session),
    store.listAllMessages({ repo: params.repo, openOnly: true }),
    params.repoCommon
      ? store.listAllMessages({ repoCommon: params.repoCommon, openOnly: true })
      : Promise.resolve([]),
  ])
  for (const record of ownRecords) {
    if (record.repo === params.repo || (params.repoCommon && record.repoCommon === params.repoCommon)) {
      byId.set(record.id, record)
    }
  }
  for (const record of repoOpen) byId.set(record.id, record)
  for (const record of commonOpen) byId.set(record.id, record)

  const own = new Set<string>()
  // The real files the session has touched itself - the safe direction of D14, about the
  // file and not about the name of the path.
  const ownRealPaths = new Set<string>()
  const otherClaims: Array<{
    session: string
    request: string
    paths: Set<string>
    /** The claimed real file -> the claimed path that resolves to it. */
    realIndex: Map<string, string>
    repo?: string
    branch?: string
  }> = []

  for (const record of byId.values()) {
    const recPaths = new Set(record.paths ?? [])
    if (recPaths.size === 0) continue
    const claimRepo = record.repo ?? params.repo
    if (record.session === params.session) {
      for (const p of recPaths) {
        own.add(p)
        ownRealPaths.add(realPathOf(claimRepo, p))
      }
      continue
    }
    const openReq = record.requests.find((r) => isRequestInProgress(r))
    if (!openReq) continue
    // A worktree of an isolated branch holds no shared state - it claims nothing.
    if (record.branch && isolated.has(record.branch)) continue
    const realIndex = new Map<string, string>()
    for (const p of recPaths) {
      const real = realPathOf(claimRepo, p)
      if (!realIndex.has(real)) realIndex.set(real, p)
    }
    otherClaims.push({
      session: record.session,
      request: openReq.id,
      paths: recPaths,
      realIndex,
      repo: record.repo,
      branch: record.branch,
    })
  }

  const hard: ScopeConflict[] = []
  const advisory: ScopeAdvisory[] = []
  for (const path of params.paths) {
    if (isExemptScopePath(path)) continue
    // The real file behind the write: two checkouts that reach one file through a symlink
    // share the bytes, and there is nothing to merge.
    const writeReal = realPathOf(params.repo, path)
    for (const claim of otherClaims) {
      const shared = claim.realIndex.get(writeReal)
      if (!claim.paths.has(path) && !shared) continue
      if (shared && !ownRealPaths.has(writeReal)) {
        // One file, two checkouts: the write of one session would be the write of the other.
        // The session that already touched the file keeps its way (D14).
        hard.push({
          path,
          session: claim.session,
          request: claim.request,
          realPath: writeReal,
          sameCheckout: !claim.repo || claim.repo === params.repo,
        })
        break
      }
      // The same file, and the session has touched it itself: the file is its own (D14).
      if (shared) continue
      if (!claim.repo || claim.repo === params.repo) {
        // The same checkout: two sessions in one directory would clobber each other -
        // unless the session has touched the path itself (D14: the safe direction).
        if (!own.has(path) && !ownRealPaths.has(writeReal)) {
          hard.push({ path, session: claim.session, request: claim.request, sameCheckout: true })
          break
        }
      } else {
        // Another worktree: the files are separate, one conflict to reconcile at the merge.
        // The path may well be the session's own work - the overlap is worth reporting anyway.
        advisory.push({
          path,
          session: claim.session,
          request: claim.request,
          ...(claim.branch ? { branch: claim.branch } : {}),
        })
      }
    }
  }
  return { hard, advisory }
}
