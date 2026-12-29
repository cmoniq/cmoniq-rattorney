import type { LedgerAttribution } from "./land-attribution.js"
import type { LandHooksConfig } from "./land-hooks-config.js"
import type { PipelineOutcome } from "./land-pipeline.js"

/**
 * What a landing needs to know.
 *
 * The options are the same for a landing on this machine and a landing on a remote: the name
 * of the remote and the flags of the features tell them apart.
 */
export interface LandOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /**
   * The primary checkout, where the commands after the landing run: the landing may remove the
   * worktree, and the commands act on the landed base branch. Without it they run in repoRoot.
   */
  readonly primaryRoot?: string
  /** The path of the worktree that holds the branch. */
  readonly worktreePath: string
  /** The branch that is landed. */
  readonly branch: string
  /** The branch the work lands in. */
  readonly base: string
  /** The remote the branch is pushed to. The empty name means a landing on this machine. */
  readonly remote: string
  /** Whether the landing only tells what it would do. */
  readonly dryRun: boolean
  /** Whether the worktree and the branch stay after the landing. */
  readonly keepWorktree: boolean
  /** Whether the checkout holds the primary checkout of the repository. */
  readonly isPrimaryCheckout: boolean
  /** Whether the commit-msg header check runs. */
  readonly commitFormatEnabled: boolean
  /** Whether the landing warns about commits that change the behaviour without documentation. */
  readonly documentationWarningEnabled: boolean
  /** Whether the ledger check runs. */
  readonly commitGateEnabled: boolean
  /** The problems of the header check of a commit, empty when the commit passes. */
  readonly checkCommitFormat: (sha: string) => string[] | Promise<string[]>
  /** The problems of the ledger check of a commit, empty when the ledger holds it. */
  readonly checkLedger: (sha: string) => string[] | Promise<string[]>
  /**
   * The wait for the status of the landed commit; absent when the feature is off or when the
   * repository names no source. A landing that stays on this machine never waits.
   */
  readonly pipelineWait?: (sha: string) => Promise<readonly PipelineOutcome[]>
  /**
   * The commands that run around the landing; absent when the repository names none. The
   * commands that run before the landing refuse it, the commands that run after it warn.
   */
  readonly hooks?: LandHooksConfig
  /** Optional fallback request id when recording rebased commits in the ledger. */
  readonly requestId?: string
  /** Optional fallback session id when recording rebased commits in the ledger. */
  readonly sessionId?: string
  /** Optional lookup of original commit ledger attribution for post-rebase recording. */
  readonly findLedgerEntry?: (sha: string) => LedgerAttribution | undefined | Promise<LedgerAttribution | undefined>
  /** Optional recorder for rebased commits missing from the ledger before push. */
  readonly recordLedger?: (sha: string, attribution: LedgerAttribution) => void | Promise<void>
  /** Optional custom ref prefix for landed markers (defaults to `refs/landed`). */
  readonly landedRefPrefix?: string
  /** In local-only repos, skip fast-forwarding the base branch checkout (caller handles sync). */
  readonly skipFfBase?: boolean
  /** Optional wait budget (ms) for `<git-common-dir>/rattorney-land.lock`. */
  readonly lockWaitMs?: number
  /** Optional progress callback invoked once when waiting on a concurrent landing lock. */
  readonly onLockWait?: (message: string) => void
  /**
   * Isolated external-check landing mode (`SRQ-RAT-206`): skip all repository-defined shell hooks
   * (`before`, `after_rebase`, `after`, `after_unlocked`), require `expectHead` to match `HEAD`,
   * and refuse without silently re-rebasing if the remote base moved.
   */
  readonly isolatedNoHooks?: boolean
  /** Expected pinned `HEAD` SHA verified before publishing (`SRQ-RAT-206`). */
  readonly expectHead?: string
  /** The moment of the landing, as a stamp in the name of the ref. */
  readonly stamp: string
}
