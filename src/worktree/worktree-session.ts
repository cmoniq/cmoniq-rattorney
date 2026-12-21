import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitInCheckout } from "../hooks/git-commands.js"

/**
 * The session that created a worktree.
 *
 * The record lives in the git directory of the worktree itself: that directory belongs to the
 * worktree alone and goes away with it, so a removed worktree takes its session with it and
 * two sessions that create worktrees at the same time never write the same file.
 */

/** The name of the file that holds the session of a worktree, in its git directory. */
export const WORKTREE_SESSION_FILE = "rattorney-session"

/**
 * The git directory of a worktree.
 *
 * A linked worktree has a directory of its own under the git directory of the repository; the
 * primary checkout holds the git directory of the repository itself.
 */
function gitDirOf(worktreePath: string): string {
  return gitInCheckout(worktreePath, ["rev-parse", "--absolute-git-dir"]).trim()
}

/**
 * Record the session that created a worktree.
 *
 * A session that is not named is not recorded: the worktree carries no session then, and the
 * list of the worktrees says so.
 */
export function recordWorktreeSession(worktreePath: string, session: string): void {
  const name = session.trim()
  if (name === "") return
  writeFileSync(join(gitDirOf(worktreePath), WORKTREE_SESSION_FILE), `${name}\n`, "utf8")
}

/**
 * The session that created a worktree.
 *
 * The empty string means that no session is recorded: the worktree was not created by
 * rattorney, or the session that created it named none.
 */
export function readWorktreeSession(worktreePath: string): string {
  try {
    const file = join(gitDirOf(worktreePath), WORKTREE_SESSION_FILE)
    if (!existsSync(file)) return ""
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}
