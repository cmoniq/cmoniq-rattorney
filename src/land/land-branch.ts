import { git } from "../hooks/git-commands.js"
import { changedPaths } from "../primary/changed-paths.js"
import { REPO_LAND_FILE } from "../charter/repo-config.js"
import { captureOriginalPatches } from "./land-attribution.js"
import { cleanUpLanding, type LandCleanupResult } from "./land-cleanup.js"
import { recoverFromBackupRef } from "./land-conflict-recovery.js"
import { landingDocumentationWarning } from "./land-documentation.js"
import {
  landAfterRebaseEnvironment,
  landHookEnvironment,
  runLandAfterHooks,
  runLandAfterRebaseHooks,
  runLandBeforeHooks,
  skipLandAfterHooks,
  type LandHookRun,
} from "./land-hooks.js"
import { acquireLandLock } from "./land-lock.js"
import type { LandOptions } from "./land-options.js"
import { publishWithRetries, recordRebasedIfNeeded } from "./land-publish-loop.js"
import { checkLandPreflight } from "./land-preflight.js"
import { rebaseOntoBase, LAND_BACKUP_REF } from "./land-rebase.js"
import { reportOfLanding } from "./land-report.js"
import { emptyLandResult, type LandResult } from "./land-result.js"

export type { LandResult } from "./land-result.js"
import {
  wayOutOfConflict,
  wayOutOfFailedAfterRebaseHook,
  wayOutOfFailedBeforeHook,
  wayOutOfFailedHeader,
  wayOutOfLandLock,
  wayOutOfRefusedPush,
  wayOutOfUnapprovedCommit,
  wayOutOfUnknownBase,
  wayOutOfUnknownPush,
} from "./land-way-out.js"

/**
 * The landing of a branch.
 *
 * Moves a linked worktree branch into its base branch under a repo-wide landing lock
 * (`<git-common-dir>/rattorney-land.lock`) so concurrent worktrees serialize fetch, rebase,
 * push, primary fast-forward, and post-land hooks cleanly. Every refusal names the command
 * that resolves it (SRQ-RAT-161, SRQ-RAT-168).
 */

function resolveUpstream(repoRoot: string, remote: string, base: string): string {
  if (remote === "") return base
  const ref = `${remote}/${base}`
  git(repoRoot, ["fetch", remote, base])
  git(repoRoot, ["rev-parse", "--verify", ref])
  return ref
}

async function checkCommits(
  options: LandOptions,
  commits: readonly string[],
  recoverableShas: ReadonlySet<string> = new Set(),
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
    if (options.commitGateEnabled && !(options.dryRun && recoverableShas.has(sha))) {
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
 * Non-dry-run landings hold `<git-common-dir>/rattorney-land.lock` across fetch, rebase,
 * ledger recording, push, primary fast-forward, after-hooks, and worktree cleanup; remote
 * CI pipeline waiting runs after the lock is released.
 */
export async function landBranch(options: LandOptions): Promise<LandResult> {
  const problems: string[] = []
  const backupRef = `${LAND_BACKUP_REF}/${options.branch}`
  const empty = emptyLandResult(options, problems, backupRef)

  if (options.dryRun) {
    return await landLocked(options, empty, problems)
  }

  const lock = await acquireLandLock({
    repoRoot: options.repoRoot,
    branch: options.branch,
    base: options.base,
    ...(options.lockWaitMs !== undefined ? { waitMs: options.lockWaitMs } : {}),
    ...(options.onLockWait ? { onWait: options.onLockWait } : {}),
  })
  if (!lock.ok) {
    problems.push(`${lock.message}\n${wayOutOfLandLock(lock.lockPath, lock.holder?.pid)}`)
    return { ...empty, problems }
  }

  let outcome: LandResult
  try {
    outcome = await landLocked(options, empty, problems)
  } finally {
    lock.release()
  }

  // Poll remote CI pipeline status only after releasing the repository landing lock so long
  // CI waits never block concurrent worktrees from landing (SRQ-RAT-166).
  if (outcome.ok && !outcome.dryRun && options.remote !== "" && options.pipelineWait) {
    const pipeline = await options.pipelineWait(outcome.landedSha)
    return { ...outcome, pipeline }
  }
  return outcome
}

async function landLocked(
  options: LandOptions,
  empty: LandResult,
  problems: string[],
): Promise<LandResult> {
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

  const recovery = await recoverFromBackupRef({
    repoRoot: options.repoRoot,
    upstream,
    commits: preflight.commits,
    backupRef: empty.backupRef,
    dryRun: options.dryRun,
    commitGateEnabled: options.commitGateEnabled,
    checkLedger: options.checkLedger,
    findLedgerEntry: options.findLedgerEntry,
    recordLedger: options.recordLedger,
    fallbackRequestId: options.requestId,
    fallbackSessionId: options.sessionId,
  })
  if (recovery.error !== undefined) {
    problems.push(
      `${recovery.error}\n${wayOutOfUnapprovedCommit(recovery.sha ?? "<the rebased commit>")}`,
    )
    return { ...empty, backupSha: recovery.backupSha, problems, commits: preflight.commits, upstream }
  }

  problems.push(...(await checkCommits(options, preflight.commits, recovery.recoverableShas)))
  if (problems.length > 0) return { ...empty, problems, upstream, commits: preflight.commits }

  if (options.dryRun) {
    return { ...empty, ok: true, problems, commits: preflight.commits, upstream, dryRun: true }
  }

  const before = runLandBeforeHooks(options.hooks?.before ?? [], { cwd: options.repoRoot, env: {} })
  if (!before.ok) {
    const failed = before.runs[before.runs.length - 1]
    problems.push(
      `the command \`${failed.command}\` of the repository configuration failed before the landing (exit code ${failed.code}):\n${failed.output}\n${wayOutOfFailedBeforeHook(options.hooks?.source ?? REPO_LAND_FILE)}`,
    )
    return { ...empty, problems, upstream, commits: preflight.commits }
  }

  const originalPatches = captureOriginalPatches(options.repoRoot, preflight.commits)
  const upstreamShaBefore = git(options.repoRoot, ["rev-parse", upstream]).trim()
  const mergeBaseBefore = git(options.repoRoot, ["merge-base", upstream, "HEAD"]).trim()

  const rebase = rebaseOntoBase({
    repoRoot: options.repoRoot,
    branch: options.branch,
    upstream,
    preserveBackup: recovery.recovered,
  })
  if (!rebase.ok) {
    problems.push(
      rebase.conflict
        ? `the rebase onto ${upstream} stopped on a conflict; the branch keeps its commits and the tip of the branch is held by ${rebase.backupRef}:\n${rebase.message}\n${wayOutOfConflict(upstream)}`
        : rebase.message,
    )
    return { ...empty, conflict: rebase.conflict, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream }
  }

  const record = await recordRebasedIfNeeded(options, upstream, originalPatches)
  if (record.error !== undefined) {
    problems.push(`${record.error}\n${wayOutOfUnapprovedCommit(record.sha ?? "<the rebased commit>")}`)
    return { ...empty, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream }
  }

  const verifyAfterRebase = (previousBaseSha: string, newBaseSha: string): string | undefined => {
    const cmds = options.hooks?.afterRebase ?? []
    if (cmds.length === 0) return undefined
    const headSha = git(options.repoRoot, ["rev-parse", "HEAD"]).trim()
    const check = runLandAfterRebaseHooks(cmds, {
      cwd: options.repoRoot,
      env: landAfterRebaseEnvironment({
        baseSha: newBaseSha,
        previousBaseSha,
        headSha,
        changedPaths: changedPaths(options.repoRoot, newBaseSha, headSha),
      }),
    })
    if (check.ok) return undefined
    const failed = check.runs[check.runs.length - 1]
    return `the command \`${failed.command}\` of the repository configuration failed after the rebase (exit code ${failed.code}):\n${failed.output}\n${wayOutOfFailedAfterRebaseHook(options.hooks?.source ?? REPO_LAND_FILE, rebase.backupRef)}`
  }

  const baseMoved = mergeBaseBefore !== upstreamShaBefore || recovery.recovered
  if (baseMoved) {
    const previousBase = recovery.recovered && recovery.previousBaseSha ? recovery.previousBaseSha : mergeBaseBefore
    const afterRebaseError = verifyAfterRebase(previousBase, upstreamShaBefore)
    if (afterRebaseError !== undefined) {
      problems.push(afterRebaseError)
      return { ...empty, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream }
    }
  }

  const published = await publishWithRetries(options, originalPatches, verifyAfterRebase)
  if (!published.ok) {
    problems.push(
      published.unknown
        ? `${published.message}\n${wayOutOfUnknownPush(options.remote, options.base)}`
        : published.message.includes("failed after the rebase")
          ? published.message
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

  const documentationWarning = options.documentationWarningEnabled
    ? landingDocumentationWarning({
        repoRoot: options.repoRoot,
        baseSha: published.baseSha,
        landedSha: published.headSha,
      })
    : ""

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
      pipeline: [],
      afterRuns,
      primarySynced: false,
      primarySyncWarning: "",
      primaryRealignBackupRef: "",
      dryRun: false,
    }
  }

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
    pipeline: [],
    afterRuns,
    primarySynced: published.primarySync?.ok ?? true,
    primarySyncWarning: published.primarySync?.warning ?? "",
    primaryRealignBackupRef: published.primarySync?.backupRef ?? "",
    dryRun: false,
  }
}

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
