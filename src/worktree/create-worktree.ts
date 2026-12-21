import { join, resolve } from "node:path"
import { git } from "../hooks/git-commands.js"
import { appendExcludePaths, ensureExcludeFile } from "./exclude-paths.js"

/**
 * The creation of a linked worktree.
 *
 * The worktree lives inside the primary checkout under `.worktrees/` (ignored via
 * `.git/info/exclude`), so every sandboxed IDE treats it as in-workspace without relaxing
 * filesystem or terminal sandbox boundaries.
 */

/** Directory inside the primary checkout holding linked worktrees (excluded via `.git/info/exclude`). */
export const WORKTREES_DIR = ".worktrees"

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
 * The worktrees of a repository live inside `.worktrees/` under the primary checkout so
 * sandboxed IDEs keep them within the active workspace root.
 */
export function defaultWorktreePath(primaryRoot: string, branch: string): string {
  const slug = branch.replace(/\//g, "-")
  return join(primaryRoot, WORKTREES_DIR, slug)
}

/** Ensure `.worktrees` is listed in the repository's `.git/info/exclude` file. */
export function excludeWorktreesDir(repoRoot: string): void {
  const excludeFile = resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "info/exclude"]).trim())
  appendExcludePaths(ensureExcludeFile(excludeFile), [WORKTREES_DIR])
}

/**
 * Create a linked worktree on a branch of its own.
 *
 * The branch of the worktree is new: a branch that exists already is a refusal of git, and
 * the caller sees its message.
 */
export function createWorktree(options: CreateWorktreeOptions): CreatedWorktree {
  const path = options.path ?? defaultWorktreePath(options.repoRoot, options.branch)
  if (resolve(path).startsWith(`${resolve(options.repoRoot, WORKTREES_DIR)}/`)) {
    excludeWorktreesDir(options.repoRoot)
  }
  const args = ["worktree", "add", "-b", options.branch, path]
  if (options.from) args.push(options.from)
  git(options.repoRoot, args)
  return { path, branch: options.branch }
}
