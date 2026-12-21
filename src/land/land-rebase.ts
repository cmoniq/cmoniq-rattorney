import { git } from "../hooks/git-commands.js"

/**
 * The safe rebase of a branch before its landing.
 *
 * The tip of the branch is kept in a backup ref before the rebase, so that a rebase that goes
 * wrong leaves the work where it was. A conflict stops the rebase: the conflict is never
 * resolved by the landing - the work of the session decides how the two sides meet.
 */

/** The namespace of the refs that hold the tip of a branch before its landing. */
export const LAND_BACKUP_REF = "refs/land-backup"

/** What the rebase of a landing needs to know. */
export interface LandRebaseOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The branch that is landed. */
  readonly branch: string
  /** The ref the branch is rebased onto. */
  readonly upstream: string
  /** Existing backup ref SHA when re-running rebase inside a retry loop. */
  readonly preserveBackup?: boolean
}

/** What the rebase of a landing has done. */
export interface LandRebaseResult {
  /** Whether the rebase finished without a conflict. */
  readonly ok: boolean
  /** The ref that holds the tip of the branch before the rebase. */
  readonly backupRef: string
  /** The commit SHA stored in the backup ref. */
  readonly backupSha: string
  /** Whether the rebase stopped on a conflict. */
  readonly conflict: boolean
  /** What git said about the rebase. */
  readonly message: string
}

/**
 * Rebase a branch onto the base, keeping a backup ref of its tip.
 *
 * The rebase is aborted when it stops on a conflict: the branch keeps the commits it had, and
 * the backup ref keeps them too. A pre-existing backup ref pointing to a different commit is
 * refused so an unfinished earlier landing is never overwritten.
 */
export function rebaseOntoBase(options: LandRebaseOptions): LandRebaseResult {
  const backupRef = `${LAND_BACKUP_REF}/${options.branch}`
  const tip = git(options.repoRoot, ["rev-parse", options.branch]).trim()
  let backupSha = tip
  if (!options.preserveBackup) {
    let existing = ""
    try {
      existing = git(options.repoRoot, ["rev-parse", "--verify", "--quiet", backupRef]).trim()
    } catch {
      existing = ""
    }
    if (existing !== "" && existing !== tip) {
      return {
        ok: false,
        backupRef,
        backupSha: existing,
        conflict: false,
        message: `The backup ref of the branch points to another commit:\n  the ref holds: ${existing}\n  the tip of the branch is: ${tip}\n\nAn earlier run of the landing was not finished. Compare the two before the ref is removed:\n  git range-diff ${existing}..${tip}`,
      }
    }
    git(options.repoRoot, ["update-ref", backupRef, tip])
  } else {
    try {
      backupSha = git(options.repoRoot, ["rev-parse", "--verify", "--quiet", backupRef]).trim()
    } catch {
      backupSha = tip
    }
  }
  try {
    const output = git(options.repoRoot, [
      "-c",
      "rebase.autoStash=false",
      "-c",
      "rebase.autoSquash=false",
      "-c",
      "rebase.updateRefs=false",
      "rebase",
      options.upstream,
    ])
    return { ok: true, backupRef, backupSha, conflict: false, message: output.trim() }
  } catch (cause) {
    const message = (cause as Error).message
    try {
      git(options.repoRoot, ["rebase", "--abort"])
    } catch {
      // The rebase was already gone - the abort is not the problem, the conflict is.
    }
    return { ok: false, backupRef, backupSha, conflict: true, message }
  }
}
