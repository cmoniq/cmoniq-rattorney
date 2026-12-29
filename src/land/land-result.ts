import type { LandHookRun } from "./land-hooks.js"
import type { LandOptions } from "./land-options.js"
import type { PipelineOutcome } from "./land-pipeline.js"

/** What a landing has done. */
export interface LandResult {
  readonly ok: boolean
  readonly unknown: boolean
  readonly conflict: boolean
  readonly retries: number
  readonly landedSha: string
  /** Post-rebase commit SHAs published onto the base branch, oldest first (`SRQ-RAT-205`). */
  readonly landedCommits: readonly string[]
  readonly baseSha: string
  readonly backupSha: string
  readonly problems: readonly string[]
  readonly commits: readonly string[]
  readonly upstream: string
  readonly backupRef: string
  readonly published: boolean
  readonly landedRef: string
  readonly removedWorktrees: readonly string[]
  readonly removedBranches: readonly string[]
  readonly localOnlyCommits: readonly string[]
  readonly uncommittedEntries: readonly string[]
  readonly documentationWarning: string
  readonly pipeline: readonly PipelineOutcome[]
  readonly afterRuns: readonly LandHookRun[]
  readonly primarySynced: boolean
  readonly primarySyncWarning: string
  readonly primaryRealignBackupRef: string
  readonly dryRun: boolean
}

/** Build the default failed/empty landing result seeded with `problems` and `backupRef`. */
export function emptyLandResult(
  options: Pick<LandOptions, "dryRun">,
  problems: string[],
  backupRef: string,
): LandResult {
  return {
    ok: false,
    unknown: false,
    conflict: false,
    retries: 0,
    landedSha: "",
    landedCommits: [],
    baseSha: "",
    backupSha: "",
    problems,
    commits: [],
    upstream: "",
    backupRef,
    published: false,
    landedRef: "",
    removedWorktrees: [],
    removedBranches: [],
    localOnlyCommits: [],
    uncommittedEntries: [],
    documentationWarning: "",
    pipeline: [],
    afterRuns: [],
    primarySynced: true,
    primarySyncWarning: "",
    primaryRealignBackupRef: "",
    dryRun: options.dryRun,
  }
}
