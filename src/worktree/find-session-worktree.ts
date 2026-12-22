import { existsSync } from "node:fs"
import { join } from "node:path"
import { sessionBranch } from "./create-session-worktree.js"
import { listWorktrees, type WorktreeEntry } from "./list-worktrees.js"
import { readWorktreeSession } from "./worktree-session.js"

/**
 * The linked worktree that holds the work of a session.
 *
 * A session that moves leaves its old worktree behind, and the old worktree still records the
 * session. The branch tells the two apart: the worktree of the session holds the branch of the
 * session (`session/<slug>`), the old one holds the branch it was left on. Without a worktree
 * that holds the branch of the session the first worktree that records it is the answer.
 */
export function findSessionWorktree(repoRoot: string, session: string): WorktreeEntry | undefined {
  const recorded = listWorktrees(repoRoot).filter(
    (entry) =>
      !entry.primary &&
      !entry.prunable &&
      existsSync(join(entry.path, ".git")) &&
      readWorktreeSession(entry.path) === session,
  )
  const branch = sessionBranch(session)
  return recorded.find((entry) => entry.branch === branch) ?? recorded[0]
}
