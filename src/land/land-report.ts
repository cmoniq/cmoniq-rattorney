import { git } from "../hooks/git-commands.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"

/**
 * The report of a landing: what the landing left behind in the primary checkout.
 *
 * The reader of a landing has to know two things: which commits of the local base branch
 * the landing did not carry - they are on this machine only - and which uncommitted entries
 * the primary checkout carries - they are the work of the sessions that worked there.
 */

/** What the landing left behind. */
export interface LandingReport {
  /** The commits of the local base branch that the landing did not carry. */
  readonly localOnlyCommits: readonly string[]
  /** The uncommitted entries of the primary checkout. */
  readonly uncommittedEntries: readonly string[]
}

/** What the report needs to know. */
export interface LandingReportOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The local base branch. */
  readonly base: string
  /** The commit the landing carried. */
  readonly landedSha: string
}

/**
 * Describe what the landing left in the primary checkout.
 *
 * The commits of the local base branch that the landing did not carry are the ones the
 * landed commit does not hold: the landing rewrote them, or it never reached them.
 */
export function reportOfLanding(options: LandingReportOptions): LandingReport {
  return {
    localOnlyCommits: localOnlyCommits(options),
    uncommittedEntries: uncommittedEntries(options.repoRoot),
  }
}

/** The commits of the local base branch that the landed commit does not hold. */
function localOnlyCommits(options: LandingReportOptions): string[] {
  let shas: string[] = []
  try {
    shas = git(options.repoRoot, ["rev-list", `${options.landedSha}..${options.base}`])
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
  } catch {
    return []
  }
  return shas.map((sha) => {
    let subject = ""
    try {
      subject = git(options.repoRoot, ["log", "-1", "--format=%s", sha]).trim()
    } catch {
      subject = ""
    }
    return `${sha.slice(0, 9)} ${subject}`.trim()
  })
}

/** The uncommitted entries of the primary checkout. */
function uncommittedEntries(repoRoot: string): string[] {
  const primary = primaryCheckoutOf(repoRoot)
  if (primary === undefined) return []
  try {
    return git(primary, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"])
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line !== "")
  } catch {
    return []
  }
}
