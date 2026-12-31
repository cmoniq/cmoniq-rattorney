import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { isClaimActive } from "../core/work-model.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import { sessionBranch } from "./create-session-worktree.js"
import { findSessionWorktree } from "./find-session-worktree.js"
import { listWorktrees } from "./list-worktrees.js"
import { readWorktreeSession } from "./worktree-session.js"

/** Inferred linked worktree path and branch for a session claiming a task without explicit flags. */
export interface InferredClaimWorktree {
  readonly worktree?: string
  readonly branch?: string
}

/**
 * Infer a claiming session's existing linked worktree and branch from the repository around `cwd`.
 *
 * Matches strictly on `sessionId` (never returning the primary checkout or another session's
 * worktree), preferring the worktree recorded via `rattorney-session` and falling back to an
 * existing linked worktree on `session/<slug>`. Returns `{}` when outside git or no linked
 * worktree exists for the session.
 */
export function inferClaimWorktree(sessionId: string, cwd?: string): InferredClaimWorktree {
  const trimmed = sessionId.trim()
  if (!trimmed) return {}
  try {
    const primary = primaryCheckoutOf(cwd ?? process.cwd())
    if (!primary) return {}
    const recorded = findSessionWorktree(primary, trimmed)
    if (recorded) {
      return {
        worktree: recorded.path,
        ...(recorded.branch ? { branch: recorded.branch } : {}),
      }
    }
    const expectedBranch = sessionBranch(trimmed)
    const byBranch = listWorktrees(primary).find(
      (entry) =>
        !entry.primary &&
        !entry.prunable &&
        entry.branch === expectedBranch &&
        existsSync(join(entry.path, ".git")),
    )
    if (!byBranch) return {}
    return {
      worktree: byBranch.path,
      ...(byBranch.branch ? { branch: byBranch.branch } : {}),
    }
  } catch {
    return {}
  }
}

/**
 * Build a matcher telling whether a linked worktree is protected by an active task claim.
 *
 * Protects worktrees matched by explicit `claim.worktree`, by the claiming session recorded in
 * the worktree's `rattorney-session` file, or by the claiming session's branch (`session/<slug>`
 * or explicit `claim.branch`). That ensures active interactive claims created without an explicit
 * `worktree` field still guard their session worktree against cleanup and `session.end` reclaim.
 */
export async function buildActiveClaimMatcher(
  store: Store,
  nowMs: number = Date.now(),
): Promise<(worktreePath: string, branch?: string) => boolean> {
  const docs = await store.listTasks({ statuses: ["ongoing", "open", "blocked"], claimedOnly: true })
  const claimedPaths = new Set<string>()
  const claimedSessions = new Set<string>()
  const claimedBranches = new Set<string>()

  for (const doc of docs) {
    const claim = doc.value.claim
    if (!isClaimActive(claim, nowMs) || !claim) continue
    if (claim.worktree) claimedPaths.add(resolve(claim.worktree))
    if (claim.sessionId) {
      claimedSessions.add(claim.sessionId)
      claimedBranches.add(sessionBranch(claim.sessionId))
    }
    if (claim.branch) claimedBranches.add(claim.branch)
  }

  return (worktreePath: string, branch?: string): boolean => {
    if (claimedPaths.has(resolve(worktreePath))) return true
    if (branch && claimedBranches.has(branch)) return true
    const session = readWorktreeSession(worktreePath)
    return session !== "" && claimedSessions.has(session)
  }
}
