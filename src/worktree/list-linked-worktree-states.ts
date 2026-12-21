import { existsSync } from "node:fs"
import { listWorktrees } from "./list-worktrees.js"
import { readWorktreeSession } from "./worktree-session.js"
import { commitsAheadOfBase, isWorktreeDirty } from "./worktree-state.js"

/**
 * The state of the linked worktrees of a repository.
 *
 * The primary checkout is not one of them: it holds the repository itself, and no session
 * created it.
 */

/** The state of one linked worktree. */
export interface WorktreeState {
  /** The root of the worktree. */
  readonly path: string
  /** The branch the worktree holds, empty when the worktree holds a detached HEAD. */
  readonly branch: string
  /** The session that created the worktree, empty when no session is recorded. */
  readonly session: string
  /** Whether the worktree holds uncommitted work. */
  readonly dirty: boolean
  /** The commits of the worktree that the base branch does not hold. */
  readonly commitsAhead: number
}

/** What the listing needs to know. */
export interface ListLinkedWorktreeStatesOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The branch the commits of the worktrees are counted against. */
  readonly base: string
}

/**
 * The state of every linked worktree of a repository.
 *
 * A worktree whose directory is gone is left out: git prunes it, and the state of a directory
 * that does not exist cannot be read.
 */
export function listLinkedWorktreeStates(options: ListLinkedWorktreeStatesOptions): WorktreeState[] {
  const states: WorktreeState[] = []
  for (const entry of listWorktrees(options.repoRoot)) {
    if (entry.primary) continue
    if (!existsSync(entry.path)) continue
    states.push({
      path: entry.path,
      branch: entry.branch,
      session: readWorktreeSession(entry.path),
      dirty: isWorktreeDirty(entry.path),
      commitsAhead: commitsAheadOfBase(entry.path, options.base),
    })
  }
  return states
}
