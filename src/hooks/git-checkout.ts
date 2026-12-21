/**
 * The identity of a checkout - the questions git answers about a directory.
 *
 * The answers are the keys of the approval slots: the canonical git directory names the
 * checkout (two worktrees of one repository are two checkouts), and the common git
 * directory names the repository (the ledger is shared by every worktree of it).
 */

import { existsSync } from "node:fs"
import { join } from "node:path"

import { canonical, gitInCheckout } from "./git-commands.js"

/** The root of the checkout the directory belongs to. */
export function gitRepoRoot(cwd: string): string {
  return canonical(gitInCheckout(cwd, ["rev-parse", "--show-toplevel"]).trim())
}

/** Per-worktree canonical git directory (keys approval tokens so parallel worktrees do not collide). */
export function gitDir(cwd: string): string {
  return canonical(gitInCheckout(cwd, ["rev-parse", "--absolute-git-dir"]).trim())
}

/** Repository-wide canonical common git directory (keys commit ledger so worktrees share approvals). */
export function gitCommonDir(cwd: string): string {
  try {
    const common = gitInCheckout(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
    if (common) return canonical(common)
  } catch {
    // Fallback for older git versions without --path-format=absolute.
  }
  return gitDir(cwd)
}

/**
 * The checkouts of the repository: the primary and every linked worktree.
 *
 * The porcelain format is the stable one: the default format is meant for humans, and its
 * layout changes with the width of the terminal.
 */
export function gitWorktreeList(cwd: string): Array<{ path: string; branch: string }> {
  let raw = ""
  try {
    raw = gitInCheckout(cwd, ["worktree", "list", "--porcelain"])
  } catch {
    // A directory that is no checkout has no worktrees.
    return []
  }
  const checkouts: Array<{ path: string; branch: string }> = []
  let path = ""
  let branch = "detached HEAD"
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (path) checkouts.push({ path, branch })
      path = line.slice("worktree ".length).trim()
      branch = "detached HEAD"
    } else if (line.startsWith("branch ")) {
      branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "")
    } else if (line.startsWith("detached")) {
      branch = "detached HEAD"
    }
  }
  if (path) checkouts.push({ path, branch })
  return checkouts
}

/**
 * Whether git is replaying commits in the checkout: a rebase keeps its state in `rebase-merge`
 * or `rebase-apply` of the git directory until it ends. A landing rebases the branch, and each
 * commit the rebase writes runs `post-commit` without an approval of its own.
 */
export function isReplayingCommits(cwd: string): boolean {
  const dir = gitDir(cwd)
  return existsSync(join(dir, "rebase-merge")) || existsSync(join(dir, "rebase-apply"))
}
