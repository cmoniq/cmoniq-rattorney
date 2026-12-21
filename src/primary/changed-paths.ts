import { git } from "../hooks/git-commands.js"

/**
 * The paths that a move of a branch writes into a checkout.
 *
 * The difference between the two trees is what the move would write into the working tree
 * of the checkout - the files that a commit of the branch touches.
 */

/** The paths that differ between two commits; the empty list when git cannot answer. */
export function changedPaths(repoRoot: string, from: string, to: string): string[] {
  try {
    return git(repoRoot, ["diff", "--name-only", "-z", from, to])
      .split("\0")
      .filter((path) => path !== "")
  } catch {
    return []
  }
}
