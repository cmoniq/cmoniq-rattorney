import { git } from "../hooks/git-commands.js"

/**
 * The worktrees of a repository.
 *
 * The primary checkout comes first in the list of git, the linked worktrees follow. Every
 * entry names the path of the worktree and the branch it holds.
 */

/** One worktree of a repository. */
export interface WorktreeEntry {
  /** The root of the worktree. */
  readonly path: string
  /** The branch the worktree holds, empty when the worktree holds a detached HEAD. */
  readonly branch: string
  /** Whether the worktree is the primary checkout of the repository. */
  readonly primary: boolean
}

/**
 * The worktrees of a repository.
 *
 * The answer is empty when the directory is not a repository.
 */
export function listWorktrees(repoRoot: string): WorktreeEntry[] {
  let output = ""
  try {
    output = git(repoRoot, ["worktree", "list", "--porcelain"])
  } catch {
    return []
  }
  const entries: WorktreeEntry[] = []
  let path = ""
  let branch = ""
  const flush = (): void => {
    if (path === "") return
    entries.push({ path, branch, primary: entries.length === 0 })
    path = ""
    branch = ""
  }
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush()
      path = line.slice("worktree ".length).trim()
    } else if (line.startsWith("branch ")) {
      branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "")
    } else if (line === "detached") {
      branch = ""
    }
  }
  flush()
  return entries
}
