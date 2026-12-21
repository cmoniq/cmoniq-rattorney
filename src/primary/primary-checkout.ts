import { gitInCheckout } from "../hooks/git-commands.js"
import { listWorktrees } from "../worktree/list-worktrees.js"

/**
 * The primary checkout of a repository.
 *
 * The primary checkout is the checkout the sessions land into: git names it first in its
 * list of the worktrees, and the uncommitted work of the machine lives in it.
 */

/** The path of the primary checkout, or undefined when the directory is no repository. */
export function primaryCheckoutOf(repoRoot: string): string | undefined {
  const primary = listWorktrees(repoRoot).find((entry) => entry.primary)
  return primary?.path
}

/**
 * The branch a checkout holds.
 *
 * The empty name means that the checkout holds a detached HEAD: git says so with an exit
 * code, and there is no branch to name.
 */
export function branchOfCheckout(checkoutPath: string): string {
  try {
    return gitInCheckout(checkoutPath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
  } catch {
    return ""
  }
}
