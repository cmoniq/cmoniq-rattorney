import { git } from "../hooks/git-commands.js"
import { listWorktrees, type WorktreeEntry } from "./list-worktrees.js"
import { isWorktreeDirty } from "./worktree-state.js"

/**
 * The clean of the linked worktrees of a repository.
 *
 * A worktree is removed when a landing has marked it as landed, when it carries no change,
 * and when no task claims it. The command is a dry run until it is told to apply the change.
 */

/** The ref namespace of a landing that reached a remote. */
export const LANDED_REF = "refs/landed"

/** The ref namespace of a landing that stayed on this machine. */
export const LANDED_LOCAL_REF = "refs/landed-local"

/** What the clean of the worktrees needs to know. */
export interface CleanWorktreesOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** Whether the worktrees are removed or only listed. */
  readonly apply: boolean
  /** Whether a task claims the worktree at that path. */
  readonly isClaimed: (path: string) => boolean
}

/** One worktree that the clean looked at. */
export interface CleanWorktreeEntry {
  /** The root of the worktree. */
  readonly path: string
  /** The branch of the worktree. */
  readonly branch: string
  /** Whether the worktree was removed. */
  readonly removed: boolean
  /** Why the worktree was kept, empty when it was removed. */
  readonly reason: string
}

/** What the clean of the worktrees has done. */
export interface CleanWorktreesResult {
  /** Every linked worktree the clean looked at. */
  readonly entries: readonly CleanWorktreeEntry[]
  /** The worktrees that were removed. */
  readonly removed: readonly string[]
}

/**
 * The ref of a landing that marked a branch as landed.
 *
 * The answer is empty when no landing marked the branch.
 */
export function landedRefOf(repoRoot: string, branch: string): string {
  for (const namespace of [LANDED_REF, LANDED_LOCAL_REF]) {
    const refs = git(repoRoot, ["for-each-ref", "--format=%(refname)", `${namespace}/${branch}`])
    const first = refs.split("\n").map((line) => line.trim()).find((line) => line !== "")
    if (first) return first
  }
  return ""
}

/** The reason why a worktree is kept, or the empty string when it may go. */
function keepReason(repoRoot: string, entry: WorktreeEntry, isClaimed: (path: string) => boolean): string {
  if (landedRefOf(repoRoot, entry.branch) === "") return "no landing has marked it as landed"
  if (isWorktreeDirty(entry.path)) return "the working tree carries a change"
  if (isClaimed(entry.path)) return "a task claims it"
  return ""
}

/**
 * List the linked worktrees that may go, and remove them when the command is told to.
 *
 * The primary checkout is never a candidate: it holds the repository itself.
 */
export function cleanWorktrees(options: CleanWorktreesOptions): CleanWorktreesResult {
  const entries: CleanWorktreeEntry[] = []
  const removed: string[] = []
  for (const entry of listWorktrees(options.repoRoot)) {
    if (entry.primary) continue
    const reason = keepReason(options.repoRoot, entry, options.isClaimed)
    if (reason !== "") {
      entries.push({ path: entry.path, branch: entry.branch, removed: false, reason })
      continue
    }
    if (options.apply) {
      git(options.repoRoot, ["worktree", "remove", entry.path])
      if (entry.branch !== "") git(options.repoRoot, ["branch", "-D", entry.branch])
    }
    entries.push({ path: entry.path, branch: entry.branch, removed: options.apply, reason: "" })
    if (options.apply) removed.push(entry.path)
  }
  return { entries, removed }
}
