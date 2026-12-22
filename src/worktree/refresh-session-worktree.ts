import { existsSync } from "node:fs"
import { gitInCheckout } from "../hooks/git-commands.js"
import { readWorktreeFacts } from "../hooks/git-context.js"
import { hasOperationInProgress, isAncestorOfRef, isSessionBranch, refExists } from "./worktree-safety.js"
import { isWorktreeDirty } from "./worktree-state.js"

/**
 * Lossless fast-forward refresh for clean, zero-ahead session worktrees (SRQ-HRN-059).
 *
 * When a session resumes on a later turn — or continues after landing an earlier commit —
 * its linked worktree can sit behind `origin/main` (or local `main`). Fast-forwarding it
 * when the tree is clean, no git operation is running, and HEAD is strictly an ancestor of
 * the base ref prevents editing stale files without risking any uncommitted or unlanded work.
 */

const ORIGIN_MAIN_REF = "refs/remotes/origin/main"
const ORIGIN_MAIN_NAME = "origin/main"
const LOCAL_MAIN_REF = "refs/heads/main"
const LOCAL_MAIN_NAME = "main"

/** Outcome of attempting to fast-forward a clean 0-ahead session worktree. */
export interface RefreshSessionWorktreeResult {
  readonly refreshed: boolean
  readonly previousSha: string
  readonly currentSha: string
  readonly targetRef: string
  readonly reason: string
}

function resolveBaseTarget(worktreePath: string): { ref: string; name: string } | undefined {
  if (refExists(worktreePath, ORIGIN_MAIN_REF)) {
    return { ref: ORIGIN_MAIN_REF, name: ORIGIN_MAIN_NAME }
  }
  if (refExists(worktreePath, LOCAL_MAIN_REF)) {
    return { ref: LOCAL_MAIN_REF, name: LOCAL_MAIN_NAME }
  }
  return undefined
}

/**
 * Fast-forward a linked `session/*` worktree onto `origin/main` (or `main`) when it is
 * strictly behind with zero unlanded commits and a clean working tree.
 */
export function refreshCleanSessionWorktree(worktreePath: string): RefreshSessionWorktreeResult {
  const skip = (reason: string, previousSha = "", targetRef = ""): RefreshSessionWorktreeResult => ({
    refreshed: false,
    previousSha,
    currentSha: previousSha,
    targetRef,
    reason,
  })

  if (!worktreePath || !existsSync(worktreePath)) return skip("worktree directory does not exist")
  const facts = readWorktreeFacts(worktreePath)
  if (!facts) return skip("not a git worktree")
  if (facts.isPrimaryCheckout) return skip("primary checkout is never auto-refreshed")
  if (!isSessionBranch(facts.branch)) return skip(`branch ${facts.branch} is not a session branch`)

  const target = resolveBaseTarget(worktreePath)
  if (!target) return skip("no main base ref found")

  let headSha = ""
  let targetSha = ""
  try {
    headSha = gitInCheckout(worktreePath, ["rev-parse", "HEAD"]).trim()
    targetSha = gitInCheckout(worktreePath, ["rev-parse", target.ref]).trim()
  } catch {
    return skip("could not resolve HEAD or base ref", "", target.name)
  }
  if (!headSha || !targetSha) return skip("empty revision", headSha, target.name)
  if (headSha === targetSha) return skip("already up to date", headSha, target.name)
  if (isWorktreeDirty(worktreePath)) return skip("working tree carries uncommitted changes", headSha, target.name)
  if (hasOperationInProgress(worktreePath)) return skip("git operation in progress", headSha, target.name)
  if (!isAncestorOfRef(worktreePath, headSha, target.ref)) {
    return skip("branch has unlanded commits ahead of base", headSha, target.name)
  }

  try {
    gitInCheckout(worktreePath, ["merge", "--ff-only", target.name])
    const updatedSha = gitInCheckout(worktreePath, ["rev-parse", "HEAD"]).trim()
    return {
      refreshed: updatedSha !== headSha,
      previousSha: headSha,
      currentSha: updatedSha,
      targetRef: target.name,
      reason: "",
    }
  } catch (cause) {
    return skip(
      `fast-forward skipped: ${cause instanceof Error ? cause.message : String(cause)}`,
      headSha,
      target.name,
    )
  }
}
