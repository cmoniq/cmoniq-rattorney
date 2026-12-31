import { dirname } from "node:path"
import { gitCommonDir } from "../hooks/git-checkout.js"
import { git } from "../hooks/git-commands.js"
import { changedPaths } from "../primary/changed-paths.js"
import { REPO_LAND_FILE } from "../charter/repo-config.js"
import { captureOriginalPatches } from "./land-attribution.js"
import { cleanUpLanding, type LandCleanupResult } from "./land-cleanup.js"
import { recoverFromBackupRef } from "./land-conflict-recovery.js"
import { landingDocumentationWarning } from "./land-documentation.js"
import {
  executeLandAfterPhase,
  executeLandAfterPhaseAsync,
  landAfterRebaseEnvironment,
  runLandAfterRebaseHooks,
  runLandBeforeHooks,
  runLandBeforeHooksAsync,
  type LandAfterContext,
} from "./land-hooks.js"
import { acquireLandLock } from "./land-lock.js"
import type { LandOptions } from "./land-options.js"
import { publishWithRetries, recordRebasedIfNeeded } from "./land-publish-loop.js"
import { checkLandPreflight, probeUnlockedUpstream } from "./land-preflight.js"
import { isolatedMovedBaseError, readPostRebaseLandedCommits, validatePinnedHeadOptions } from "./land-record-delivery.js"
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
        problems.push(`the commit ${sha} does not pass the commit-msg check: ${problem}\n${wayOutOfFailedHeader(sha)}`)
      }
    }
    if (options.commitGateEnabled && !(options.dryRun && recoverableShas.has(sha))) {
      for (const problem of await options.checkLedger(sha)) {
        problems.push(`the commit ${sha} is not approved in the ledger: ${problem}\n${wayOutOfUnapprovedCommit(sha)}`)
      }
    }
  }
  return problems
}

/**
 * Land a branch into its base branch.
 *
 * Non-dry-run landings run pre-checks and `land.before` hooks before acquiring
 * `<git-common-dir>/rattorney-land.lock` so slow or failing gates in one worktree never block
 * concurrent landings. The lock wraps fetch, rebase, ledger recording, conditional
 * `after_rebase`, push, primary fast-forward, in-lock `after` hooks, and worktree cleanup;
 * `after_unlocked` hooks and remote CI pipeline waiting run after the lock is released.
 */
export async function landBranch(options: LandOptions): Promise<LandResult> {
  const problems: string[] = []
  const backupRef = `${LAND_BACKUP_REF}/${options.branch}`
  const empty = emptyLandResult(options, problems, backupRef)

  if (options.dryRun) {
    return (await landLocked(options, empty, problems, false)).result
  }

  let beforeRan = false
  const beforeCommands = options.isolatedNoHooks ? [] : (options.hooks?.before ?? [])
  if (beforeCommands.length > 0) {
    const pre = await runUnlockedBefore(options, empty, problems, beforeCommands)
    if (pre.stop) return pre.result
    beforeRan = pre.beforeRan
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
  let afterContext: LandAfterContext | undefined
  try {
    const locked = await landLocked(options, empty, problems, beforeRan)
    outcome = locked.result
    afterContext = locked.afterContext
  } finally {
    lock.release()
  }

  // Run unlocked post-land hooks after releasing `rattorney-land.lock` so slow rebuilds or
  // network sync steps never block concurrent worktrees from landing (SRQ-RAT-161).
  if (outcome.ok && !outcome.dryRun && !options.isolatedNoHooks && afterContext && (options.hooks?.afterUnlocked?.length ?? 0) > 0) {
    const unlockedRuns = await executeLandAfterPhaseAsync(options.hooks?.afterUnlocked, afterContext)
    outcome = { ...outcome, afterRuns: [...outcome.afterRuns, ...unlockedRuns] }
  }

  // Poll remote CI pipeline status only after releasing the repository landing lock so long
  // CI waits never block concurrent worktrees from landing (SRQ-RAT-166).
  if (outcome.ok && !outcome.dryRun && options.remote !== "" && options.pipelineWait) {
    const pipeline = await options.pipelineWait(outcome.landedSha)
    return { ...outcome, pipeline }
  }
  return outcome
}

function formatFailedBeforeHook(command: string, code: number, output: string, source?: string): string {
  return `the command \`${command}\` of the repository configuration failed before the landing (exit code ${code}):\n${output}\n${wayOutOfFailedBeforeHook(source ?? REPO_LAND_FILE)}`
}

async function runUnlockedBefore(
  options: LandOptions,
  empty: LandResult,
  problems: string[],
  beforeCommands: readonly string[],
): Promise<{ readonly stop: true; readonly result: LandResult } | { readonly stop: false; readonly beforeRan: boolean }> {
  problems.push(...validatePinnedHeadOptions(options))
  if (problems.length > 0) return { stop: true, result: { ...empty, problems } }
  const probed = probeUnlockedUpstream(options.repoRoot, options.remote, options.base)
  if (!probed.ok) {
    problems.push(`the base branch ${options.base} of the remote ${options.remote} is not known: ${probed.message}\n${wayOutOfUnknownBase(options.remote, options.base)}`)
    return { stop: true, result: { ...empty, problems } }
  }
  if (!probed.hasLocalRef) return { stop: false, beforeRan: false }
  const preflight = checkLandPreflight({
    repoRoot: options.repoRoot, ...(options.primaryRoot ? { primaryRoot: options.primaryRoot } : {}),
    branch: options.branch, base: options.base, upstream: probed.upstream, isPrimaryCheckout: options.isPrimaryCheckout,
  })
  problems.push(...preflight.problems)
  if (problems.length > 0) return { stop: true, result: { ...empty, problems, upstream: probed.upstream } }
  const recovery = await recoverFromBackupRef({
    repoRoot: options.repoRoot, upstream: probed.upstream, commits: preflight.commits, backupRef: empty.backupRef,
    dryRun: true, commitGateEnabled: options.commitGateEnabled, checkLedger: options.checkLedger,
    findLedgerEntry: options.findLedgerEntry, recordLedger: options.recordLedger,
    fallbackRequestId: options.requestId, fallbackSessionId: options.sessionId,
  })
  if (recovery.error !== undefined) {
    problems.push(`${recovery.error}\n${wayOutOfUnapprovedCommit(recovery.sha ?? "<the rebased commit>")}`)
    return { stop: true, result: { ...empty, backupSha: recovery.backupSha, problems, commits: preflight.commits, upstream: probed.upstream } }
  }
  problems.push(...(await checkCommits({ ...options, dryRun: true }, preflight.commits, recovery.recoverableShas)))
  if (problems.length > 0) return { stop: true, result: { ...empty, problems, upstream: probed.upstream, commits: preflight.commits } }
  const before = await runLandBeforeHooksAsync(beforeCommands, { cwd: options.repoRoot, env: {} })
  if (!before.ok) {
    const failed = before.runs[before.runs.length - 1]
    problems.push(formatFailedBeforeHook(failed.command, failed.code, failed.output, options.hooks?.source))
    return { stop: true, result: { ...empty, problems, upstream: probed.upstream, commits: preflight.commits } }
  }
  return { stop: false, beforeRan: true }
}

async function landLocked(
  options: LandOptions,
  empty: LandResult,
  problems: string[],
  beforeRan: boolean,
): Promise<{ readonly result: LandResult; readonly afterContext?: LandAfterContext }> {
  problems.push(...validatePinnedHeadOptions(options))
  if (problems.length > 0) return { result: { ...empty, problems } }

  let upstream = ""
  try {
    upstream = resolveUpstream(options.repoRoot, options.remote, options.base)
  } catch (cause) {
    problems.push(
      `the base branch ${options.base} of the remote ${options.remote} is not known: ${(cause as Error).message}\n${wayOutOfUnknownBase(options.remote, options.base)}`,
    )
    return { result: { ...empty, problems } }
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
  if (problems.length > 0) return { result: { ...empty, problems, upstream } }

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
    return { result: { ...empty, backupSha: recovery.backupSha, problems, commits: preflight.commits, upstream } }
  }

  problems.push(...(await checkCommits(options, preflight.commits, recovery.recoverableShas)))
  if (problems.length > 0) return { result: { ...empty, problems, upstream, commits: preflight.commits } }

  if (options.dryRun) {
    if (options.isolatedNoHooks) {
      const moved = isolatedMovedBaseError(options.repoRoot, upstream, options.expectHead)
      if (moved !== undefined) {
        problems.push(moved)
        return { result: { ...empty, problems, upstream, commits: preflight.commits, dryRun: true } }
      }
    }
    return { result: { ...empty, ok: true, problems, commits: preflight.commits, upstream, dryRun: true } }
  }

  if (!options.isolatedNoHooks && !beforeRan) {
    const before = runLandBeforeHooks(options.hooks?.before ?? [], { cwd: options.repoRoot, env: {} })
    if (!before.ok) {
      const failed = before.runs[before.runs.length - 1]
      problems.push(formatFailedBeforeHook(failed.command, failed.code, failed.output, options.hooks?.source))
      return { result: { ...empty, problems, upstream, commits: preflight.commits } }
    }
  }

  const originalPatches = captureOriginalPatches(options.repoRoot, preflight.commits)
  const upstreamShaBefore = git(options.repoRoot, ["rev-parse", upstream]).trim()
  const mergeBaseBefore = git(options.repoRoot, ["merge-base", upstream, "HEAD"]).trim()

  if (options.isolatedNoHooks) {
    const moved = isolatedMovedBaseError(options.repoRoot, upstream, options.expectHead)
    if (moved !== undefined) {
      problems.push(moved)
      return { result: { ...empty, problems, commits: preflight.commits, upstream } }
    }
  }

  const rebase = options.isolatedNoHooks
    ? { ok: true, conflict: false, backupRef: empty.backupRef, backupSha: "", message: "" }
    : rebaseOntoBase({ repoRoot: options.repoRoot, branch: options.branch, upstream, preserveBackup: recovery.recovered })
  if (!rebase.ok) {
    problems.push(
      rebase.conflict
        ? `the rebase onto ${upstream} stopped on a conflict; the branch keeps its commits and the tip of the branch is held by ${rebase.backupRef}:\n${rebase.message}\n${wayOutOfConflict(upstream)}`
        : rebase.message,
    )
    return { result: { ...empty, conflict: rebase.conflict, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream } }
  }

  const record = await recordRebasedIfNeeded(options, upstream, originalPatches)
  if (record.error !== undefined) {
    problems.push(`${record.error}\n${wayOutOfUnapprovedCommit(record.sha ?? "<the rebased commit>")}`)
    return { result: { ...empty, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream } }
  }

  const verifyAfterRebase = (previousBaseSha: string, newBaseSha: string): string | undefined => {
    const cmds = options.isolatedNoHooks ? [] : (options.hooks?.afterRebase ?? [])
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
      return { result: { ...empty, backupSha: rebase.backupSha, problems, commits: preflight.commits, upstream } }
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
      result: {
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
      },
    }
  }

  const landedCommits = readPostRebaseLandedCommits(options.repoRoot, published.baseSha, published.headSha)
  const documentationWarning = options.documentationWarningEnabled
    ? landingDocumentationWarning({
        repoRoot: options.repoRoot,
        baseSha: published.baseSha,
        landedSha: published.headSha,
      })
    : ""

  const hookRoot = options.primaryRoot ?? options.repoRoot
  const fallbackPrimary = options.primaryRoot ?? dirname(gitCommonDir(options.repoRoot))
  const baseAfterContext: LandAfterContext = {
    cwd: hookRoot,
    baseSha: published.baseSha,
    landedSha: published.headSha,
    pushed: options.remote !== "",
    changedPaths: changedPaths(hookRoot, published.baseSha, published.headSha),
    primarySynced: published.primarySync?.ok ?? true,
    primarySyncWarning: published.primarySync?.warning ?? "",
  }
  const afterRuns = options.isolatedNoHooks ? [] : executeLandAfterPhase(options.hooks?.after, baseAfterContext)

  if (options.remote === "" && options.skipFfBase) {
    const report = reportOfLanding({ repoRoot: options.repoRoot, base: options.base, landedSha: published.headSha })
    return {
      afterContext: baseAfterContext,
      result: {
        ...empty, ok: true, retries: published.retries, landedSha: published.headSha, landedCommits,
        baseSha: published.baseSha, backupSha: rebase.backupSha, problems, commits: preflight.commits,
        upstream, backupRef: rebase.backupRef, localOnlyCommits: report.localOnlyCommits,
        uncommittedEntries: report.uncommittedEntries, documentationWarning, afterRuns, primarySynced: false,
      },
    }
  }

  const report = reportOfLanding({ repoRoot: options.repoRoot, base: options.base, landedSha: published.headSha })
  const cleanup: LandCleanupResult = cleanUpLanding({
    repoRoot: options.repoRoot, branch: options.branch, backupRef: rebase.backupRef, backupSha: rebase.backupSha,
    keepWorktree: options.keepWorktree, worktreePath: options.worktreePath, remote: options.remote !== "",
    landedRefPrefix: options.landedRefPrefix, stamp: options.stamp,
  })
  const unlockedCwd = cleanup.removedWorktrees.includes(hookRoot) ? fallbackPrimary : hookRoot

  return {
    afterContext: { ...baseAfterContext, cwd: unlockedCwd },
    result: {
      ...empty, ok: true, retries: published.retries, landedSha: published.headSha, landedCommits,
      baseSha: published.baseSha, backupSha: rebase.backupSha, problems, commits: preflight.commits,
      upstream, backupRef: rebase.backupRef, published: true, landedRef: cleanup.landedRef,
      removedWorktrees: cleanup.removedWorktrees, removedBranches: cleanup.removedBranches,
      localOnlyCommits: report.localOnlyCommits, uncommittedEntries: report.uncommittedEntries,
      documentationWarning, afterRuns, primarySynced: published.primarySync?.ok ?? true,
      primarySyncWarning: published.primarySync?.warning ?? "",
      primaryRealignBackupRef: published.primarySync?.backupRef ?? "",
    },
  }
}
