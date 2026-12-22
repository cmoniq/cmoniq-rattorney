import { git } from "../hooks/git-commands.js"
import { changedPaths } from "../primary/changed-paths.js"
import { REPO_LAND_FILE } from "../charter/repo-config.js"
import { captureOriginalPatches } from "./land-attribution.js"
import { cleanUpLanding, type LandCleanupResult } from "./land-cleanup.js"
import { landingDocumentationWarning } from "./land-documentation.js"
import { landHookEnvironment, runLandAfterHooks, runLandBeforeHooks, skipLandAfterHooks, type LandHookRun } from "./land-hooks.js"
import type { LandOptions } from "./land-options.js"
import type { PipelineOutcome } from "./land-pipeline.js"
import { publishWithRetries, recordRebasedIfNeeded } from "./land-publish-loop.js"
import { checkLandPreflight } from "./land-preflight.js"
import { rebaseOntoBase, LAND_BACKUP_REF } from "./land-rebase.js"
import { reportOfLanding } from "./land-report.js"
import {
  wayOutOfConflict,
  wayOutOfFailedAfterHook,
  wayOutOfFailedBeforeHook,
  wayOutOfFailedHeader,
  wayOutOfRefusedPush,
  wayOutOfUnapprovedCommit,
  wayOutOfUnknownBase,
  wayOutOfUnknownPush,
} from "./land-way-out.js"

/**
 * The landing of a branch.
 *
 * A landing moves the work of a branch into the base branch. The checks run first, the rebase
 * keeps a backup ref, the publishing never forces, and the housekeeping writes the ref that
 * marks the landing.
 *
 * Every reason why the landing did not run names the command that resolves it (SRQ-RAT-168).
 */

/** What a landing has done. */
export interface LandResult {
  /** Whether the work landed. */
  readonly ok: boolean
  /** True when the remote push could not be confirmed (exit code 3). */
  readonly unknown: boolean
  /** True when rebase stopped on a conflict. */
  readonly conflict: boolean
  /** Number of retries caused by remote base moving during push. */
  readonly retries: number
  /** The commit SHA that landed (or HEAD on unknown). */
  readonly landedSha: string
  /** The base branch SHA the successful landing was rebased onto. */
  readonly baseSha: string
  /** The commit SHA saved in the backup ref before the first rebase. */
  readonly backupSha: string
  /** The reasons why the landing did not run. */
  readonly problems: readonly string[]
  /** The commits that the landing carried. */
  readonly commits: readonly string[]
  /** The ref the branch was rebased onto. */
  readonly upstream: string
  /** The ref that holds the tip of the branch before the rebase. */
  readonly backupRef: string
  /** Whether the work was published. */
  readonly published: boolean
  /** The ref that marks the branch as landed, empty when nothing landed. */
  readonly landedRef: string
  /** The worktrees that were removed. */
  readonly removedWorktrees: readonly string[]
  /** The branches that were removed. */
  readonly removedBranches: readonly string[]
  /** The commits of the local base branch that the landing did not carry. */
  readonly localOnlyCommits: readonly string[]
  /** The uncommitted entries of the primary checkout. */
  readonly uncommittedEntries: readonly string[]
  /** The warning about commits that change the behaviour without documentation, empty when there is none. */
  readonly documentationWarning: string
  /** What the pipeline of the landed commit did; empty when nothing waited for it. */
  readonly pipeline: readonly PipelineOutcome[]
  /** The commands that ran after the landing; a failed one is a warning, not a refusal. */
  readonly afterRuns: readonly LandHookRun[]
  /** Whether the primary checkout's local base branch was synced to the landed commit. */
  readonly primarySynced: boolean
  /** Detailed warning when the primary checkout could not advance, empty when synced. */
  readonly primarySyncWarning: string
  /** Backup ref written when automatic lossless realignment ran, empty otherwise. */
  readonly primaryRealignBackupRef: string
  /** Whether the landing only told what it would do. */
  readonly dryRun: boolean
}

/**
 * The ref the branch is rebased onto.
 *
 * A landing that reaches a remote rebases onto the base branch of that remote, a landing on
 * this machine onto the local base branch.
 */
function resolveUpstream(repoRoot: string, remote: string, base: string): string {
  if (remote === "") return base
  const ref = `${remote}/${base}`
  git(repoRoot, ["fetch", remote, base])
  git(repoRoot, ["rev-parse", "--verify", ref])
  return ref
}

/** The problems of the checks that the features enable. */
async function checkCommits(
  options: LandOptions,
  commits: readonly string[],
): Promise<string[]> {
  const problems: string[] = []
  for (const sha of commits) {
    if (options.commitFormatEnabled) {
      for (const problem of await options.checkCommitFormat(sha)) {
        problems.push(
          `the commit ${sha} does not pass the commit-msg check: ${problem}\n${wayOutOfFailedHeader(sha)}`,
        )
      }
    }
    if (options.commitGateEnabled) {
      for (const problem of await options.checkLedger(sha)) {
        problems.push(
          `the commit ${sha} is not approved in the ledger: ${problem}\n${wayOutOfUnapprovedCommit(sha)}`,
        )
      }
    }
  }
  return problems
}

/**
 * Land a branch into its base branch.
 *
 * The answer names every reason why the landing did not run. A landing that stops on a
 * conflict keeps the backup ref of the branch and never resolves the conflict itself.
 */
export async function landBranch(options: LandOptions): Promise<LandResult> {
  const problems: string[] = []
  const backupRef = `${LAND_BACKUP_REF}/${options.branch}`
  const empty = {
    ok: false,
    unknown: false,
    conflict: false,
    retries: 0,
    landedSha: "",
    baseSha: "",
    backupSha: "",
    problems,
    commits: [] as string[],
    upstream: "",
    backupRef,
    published: false,
    landedRef: "",
    removedWorktrees: [] as string[],
    removedBranches: [] as string[],
    localOnlyCommits: [] as string[],
    uncommittedEntries: [] as string[],
    documentationWarning: "",
    pipeline: [] as PipelineOutcome[],
    afterRuns: [] as LandHookRun[],
    primarySynced: true,
    primarySyncWarning: "",
    primaryRealignBackupRef: "",
    dryRun: options.dryRun,
  }

  let upstream = ""
  try {
    upstream = resolveUpstream(options.repoRoot, options.remote, options.base)
  } catch (cause) {
    problems.push(
      `the base branch ${options.base} of the remote ${options.remote} is not known: ${(cause as Error).message}\n${wayOutOfUnknownBase(options.remote, options.base)}`,
    )
    return { ...empty, problems }
  }

  const preflight = checkLandPreflight({
    repoRoot: options.repoRoot,
    ...(options.primaryRoot ? { primaryRoot: options.primaryRoot } : {}),
    branch: options.branch,
    base: options.base,
    upstream,
    isPrimaryCheckout: options.isPrimaryCheckout,
  })
  problems.push(...preflight.problems)
  if (problems.length > 0) return { ...empty, problems, upstream }

  problems.push(...(await checkCommits(options, preflight.commits)))
  if (problems.length > 0) return { ...empty, problems, upstream, commits: preflight.commits }

  if (options.dryRun) {
    return { ...empty, ok: true, problems, commits: preflight.commits, upstream, dryRun: true }
  }

  // The commands of the repository run before the landing changes anything: a command that
  // fails refuses the landing, and nothing has been changed (SRQ-RAT-153).
  const before = runLandBeforeHooks(options.hooks?.before ?? [], {
    cwd: options.repoRoot,
    env: {},
  })
  if (!before.ok) {
    const failed = before.runs[before.runs.length - 1]
    problems.push(
      `the command \`${failed.command}\` of the repository configuration failed before the landing (exit code ${failed.code}):\n${failed.output}\n${wayOutOfFailedBeforeHook(options.hooks?.source ?? REPO_LAND_FILE)}`,
    )
    return { ...empty, problems, upstream, commits: preflight.commits }
  }

  const originalPatches = captureOriginalPatches(options.repoRoot, preflight.commits)

  const rebase = rebaseOntoBase({
    repoRoot: options.repoRoot,
    branch: options.branch,
    upstream,
  })
  if (!rebase.ok) {
    problems.push(
      rebase.conflict
        ? `the rebase onto ${upstream} stopped on a conflict; the branch keeps its commits and the tip of the branch is held by ${rebase.backupRef}:\n${rebase.message}\n${wayOutOfConflict(upstream)}`
        : rebase.message,
    )
    return {
      ...empty,
      conflict: rebase.conflict,
      backupSha: rebase.backupSha,
      problems,
      commits: preflight.commits,
      upstream,
    }
  }

  const record = await recordRebasedIfNeeded(options, upstream, originalPatches)
  if (record.error !== undefined) {
    problems.push(
      `${record.error}\n${wayOutOfUnapprovedCommit(record.sha ?? "<the rebased commit>")}`,
    )
    return { ...empty, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream }
  }

  const published = await publishWithRetries(options, originalPatches)
  if (!published.ok) {
    problems.push(
      published.unknown
        ? `${published.message}\n${wayOutOfUnknownPush(options.remote, options.base)}`
        : `the work could not be published: ${published.message}\n${wayOutOfRefusedPush()}`,
    )
    return {
      ...empty,
      unknown: published.unknown,
      conflict: published.conflict,
      retries: published.retries,
      landedSha: published.headSha,
      baseSha: published.baseSha,
      backupSha: rebase.backupSha,
      problems,
      commits: preflight.commits,
      upstream,
    }
  }

  // The pipeline of the landed commit is asked after the push. A landing that stays on this
  // machine has no pipeline to wait for, and the state of the pipeline never changes the
  // result of the landing.
  const wait = options.pipelineWait
  const pipeline: readonly PipelineOutcome[] =
    options.remote === "" || !wait ? [] : await wait(published.headSha)

  // The warning about missing documentation is read after the work landed: it names the
  // commits the landing carried, and it never changes the result of the landing (SRQ-RAT-165).
  const documentationWarning = options.documentationWarningEnabled
    ? landingDocumentationWarning({
        repoRoot: options.repoRoot,
        baseSha: published.baseSha,
        landedSha: published.headSha,
      })
    : ""

  // The commands of the repository run after the landing: a command that fails is a warning
  // that names the command, and the landing stands (SRQ-RAT-161).
  const afterRuns = runAfterHooks(options, published)

  if (options.remote === "" && options.skipFfBase) {
    const report = reportOfLanding({
      repoRoot: options.repoRoot,
      base: options.base,
      landedSha: published.headSha,
    })
    return {
      ok: true,
      unknown: false,
      conflict: false,
      retries: published.retries,
      landedSha: published.headSha,
      baseSha: published.baseSha,
      backupSha: rebase.backupSha,
      problems,
      commits: preflight.commits,
      upstream,
      backupRef: rebase.backupRef,
      published: false,
      landedRef: "",
      removedWorktrees: [],
      removedBranches: [],
      localOnlyCommits: report.localOnlyCommits,
      uncommittedEntries: report.uncommittedEntries,
      documentationWarning,
      pipeline,
      afterRuns,
      primarySynced: false,
      primarySyncWarning: "",
      primaryRealignBackupRef: "",
      dryRun: false,
    }
  }

  // The report is read before the housekeeping: the housekeeping removes the worktree of the
  // branch, and the report of the primary checkout needs the repository to be there.
  const report = reportOfLanding({
    repoRoot: options.repoRoot,
    base: options.base,
    landedSha: published.headSha,
  })

  const cleanup: LandCleanupResult = cleanUpLanding({
    repoRoot: options.repoRoot,
    branch: options.branch,
    backupRef: rebase.backupRef,
    backupSha: rebase.backupSha,
    keepWorktree: options.keepWorktree,
    worktreePath: options.worktreePath,
    remote: options.remote !== "",
    landedRefPrefix: options.landedRefPrefix,
    stamp: options.stamp,
  })

  return {
    ok: true,
    unknown: false,
    conflict: false,
    retries: published.retries,
    landedSha: published.headSha,
    baseSha: published.baseSha,
    backupSha: rebase.backupSha,
    problems,
    commits: preflight.commits,
    upstream,
    backupRef: rebase.backupRef,
    published: true,
    landedRef: cleanup.landedRef,
    removedWorktrees: cleanup.removedWorktrees,
    removedBranches: cleanup.removedBranches,
    localOnlyCommits: report.localOnlyCommits,
    uncommittedEntries: report.uncommittedEntries,
    documentationWarning,
    pipeline,
    afterRuns,
    primarySynced: published.primarySync?.ok ?? true,
    primarySyncWarning: published.primarySync?.warning ?? "",
    primaryRealignBackupRef: published.primarySync?.backupRef ?? "",
    dryRun: false,
  }
}

/**
 * The commands of the repository that run after the landing (SRQ-RAT-161).
 *
 * The commands read the landed commit, the commit it was rebased onto, whether the work
 * reached a remote and the paths the landed commits touch. A command that fails is a
 * warning that names the command - the landing stands. When an online landing could not
 * advance the primary checkout, the after-hooks are skipped rather than rebuilding stale code.
 */
function runAfterHooks(
  options: LandOptions,
  published: {
    readonly headSha: string
    readonly baseSha: string
    readonly primarySync?: { readonly ok: boolean; readonly warning: string }
  },
): readonly LandHookRun[] {
  const hooks = options.hooks
  if (!hooks || hooks.after.length === 0) return []
  if (options.remote !== "" && published.primarySync && !published.primarySync.ok) {
    const reason =
      `skipped because the primary checkout did not advance to ${published.headSha.slice(0, 9)}` +
      (published.primarySync.warning ? `: ${published.primarySync.warning}` : "")
    return skipLandAfterHooks(hooks.after, reason)
  }
  const root = options.primaryRoot ?? options.repoRoot
  return runLandAfterHooks(hooks.after, {
    cwd: root,
    env: landHookEnvironment({
      baseSha: published.baseSha,
      landedSha: published.headSha,
      pushed: options.remote !== "",
      changedPaths: changedPaths(root, published.baseSha, published.headSha),
    }),
  })
}
