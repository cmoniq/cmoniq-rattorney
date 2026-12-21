import { resolve } from "node:path"
import { git } from "../hooks/git-commands.js"

/**
 * The housekeeping of a landed branch.
 *
 * A landing writes a ref that names the branch and the moment it landed, removes the backup
 * ref of the rebase, and takes the worktree and the branch away - unless the session asks to
 * keep them.
 */

/** The namespace of the refs that mark a branch as landed. */
export const LANDED_REF = "refs/landed"

/** The namespace of the refs that mark a branch as landed on this machine. */
export const LANDED_LOCAL_REF = "refs/landed-local"

/** What the housekeeping of a landing needs to know. */
export interface LandCleanupOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The branch that was landed. */
  readonly branch: string
  /** The ref that holds the tip of the branch before the rebase. */
  readonly backupRef: string
  /** The commit SHA stored in the backup ref before the first rebase. */
  readonly backupSha?: string
  /** Whether the worktree and the branch stay. */
  readonly keepWorktree: boolean
  /** The path of the worktree that holds the branch. */
  readonly worktreePath: string
  /** Whether the landing reached a remote. */
  readonly remote: boolean
  /** Optional custom ref namespace prefix (e.g. `refs/landed-offline`). */
  readonly landedRefPrefix?: string
  /** The moment of the landing, as a stamp in the name of the ref. */
  readonly stamp: string
}

/** What the housekeeping of a landing has done. */
export interface LandCleanupResult {
  /** The ref that marks the branch as landed. */
  readonly landedRef: string
  /** The worktrees that were removed. */
  readonly removedWorktrees: readonly string[]
  /** The branches that were removed. */
  readonly removedBranches: readonly string[]
}

/**
 * Write the ref that marks a landing, remove the backup ref, and take the work away.
 *
 * The landed ref is written before anything is removed: it is the proof that the work landed,
 * and it survives the removal of the worktree and the branch. The removal runs in the
 * directory of the repository itself: the worktree that is removed is the directory the
 * command would run in otherwise.
 */
export function cleanUpLanding(options: LandCleanupOptions): LandCleanupResult {
  const namespace = options.landedRefPrefix?.trim() || (options.remote ? LANDED_REF : LANDED_LOCAL_REF)
  const landedRef = `${namespace}/${options.branch}/${options.stamp}`
  git(options.repoRoot, ["update-ref", landedRef, "HEAD"])
  if (options.backupSha) {
    git(options.repoRoot, ["update-ref", "-d", options.backupRef, options.backupSha])
  } else {
    git(options.repoRoot, ["update-ref", "-d", options.backupRef])
  }

  const removedWorktrees: string[] = []
  const removedBranches: string[] = []
  if (!options.keepWorktree) {
    const repository = repositoryDirOf(options.repoRoot)
    git(repository, ["worktree", "remove", options.worktreePath])
    removedWorktrees.push(options.worktreePath)
    git(repository, ["branch", "-D", options.branch])
    removedBranches.push(options.branch)
  }
  return { landedRef, removedWorktrees, removedBranches }
}

/**
 * The directory of the repository itself, the one that stays when a worktree is removed.
 *
 * The common directory of the repository is the place of the primary checkout; it exists as
 * long as the repository exists.
 */
export function repositoryDirOf(repoRoot: string): string {
  const common = git(repoRoot, ["rev-parse", "--git-common-dir"]).trim()
  return resolve(repoRoot, common)
}
