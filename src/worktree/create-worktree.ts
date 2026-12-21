import { basename, dirname, join } from "node:path"
import { git } from "../hooks/git-commands.js"

/**
 * The creation of a linked worktree.
 *
 * The worktree lives next to the primary checkout, in a directory that carries the name of the
 * repository - a path of the machine is never written in the code, it is derived from the
 * repository that is worked on.
 */

/** What the creation of a worktree needs to know. */
export interface CreateWorktreeOptions {
  /** The root of the repository the worktree is created in. */
  readonly repoRoot: string
  /** The branch of the new worktree. */
  readonly branch: string
  /** The path of the new worktree. The default is derived from the repository. */
  readonly path?: string
  /** The revision the branch starts at. The default is the head of the current branch. */
  readonly from?: string
}

/** The worktree that was created. */
export interface CreatedWorktree {
  /** The root of the new worktree. */
  readonly path: string
  /** The branch of the new worktree. */
  readonly branch: string
}

/**
 * The path of a worktree that the caller did not name.
 *
 * The worktrees of a repository live in a sibling directory of the primary checkout whose name
 * carries the name of the repository.
 */
export function defaultWorktreePath(primaryRoot: string, branch: string): string {
  const slug = branch.replace(/\//g, "-")
  return join(dirname(primaryRoot), `${basename(primaryRoot)}.worktrees`, slug)
}

/**
 * Create a linked worktree on a branch of its own.
 *
 * The branch of the worktree is new: a branch that exists already is a refusal of git, and
 * the caller sees its message.
 */
export function createWorktree(options: CreateWorktreeOptions): CreatedWorktree {
  const path = options.path ?? defaultWorktreePath(options.repoRoot, options.branch)
  const args = ["worktree", "add", "-b", options.branch, path]
  if (options.from) args.push(options.from)
  git(options.repoRoot, args)
  return { path, branch: options.branch }
}
