import { git } from "../hooks/git-commands.js"
import { syncPrimaryCheckout, type PrimarySyncResult } from "../primary/sync-primary-checkout.js"
import { recordRebasedCommits } from "./land-attribution.js"
import type { LandOptions } from "./land-options.js"
import { confirmRemotePush, fastForwardLocalBase, pushToRemote } from "./land-publish.js"
import { rebaseOntoBase } from "./land-rebase.js"

/**
 * The publishing of a landing.
 *
 * A landing on this machine fast-forwards the local base branch of the primary checkout; a
 * landing on a remote pushes the branch and confirms the push, and tries again when the base
 * branch of the remote moved while the push was on its way.
 */

/** How often a landing tries again when the base branch moved while the push was sent. */
const PUBLISH_ATTEMPTS = 3

/** Outcome of the publishing loop (local or remote). */
export interface PublishLoopOutcome {
  readonly ok: boolean
  readonly unknown: boolean
  readonly conflict: boolean
  readonly retries: number
  readonly headSha: string
  readonly baseSha: string
  readonly message: string
  readonly primarySync?: PrimarySyncResult
}

/** Record rebased commits into the ledger when commitGate and recorder are active. */
export async function recordRebasedIfNeeded(
  options: LandOptions,
  upstream: string,
  originalPatches: ReadonlyMap<string, string>,
): Promise<{ readonly error?: string; readonly sha?: string }> {
  if (!options.commitGateEnabled || !options.recordLedger) return {}
  const recorded = await recordRebasedCommits({
    repoRoot: options.repoRoot,
    upstream,
    originalPatches,
    fallbackRequestId: options.requestId,
    fallbackSessionId: options.sessionId,
    isApproved: async (sha) => (await options.checkLedger(sha)).length === 0,
    findLedgerEntry: options.findLedgerEntry ?? (() => undefined),
    recordLedger: options.recordLedger,
  })
  return recorded.ok ? {} : { error: recorded.error, sha: recorded.sha }
}

/** The publishing of the branch, with post-push confirmation and retries when remote base moves. */
export async function publishWithRetries(
  options: LandOptions,
  originalPatches: ReadonlyMap<string, string>,
  verifyAfterRebase?: (previousBaseSha: string, newBaseSha: string) => string | undefined,
): Promise<PublishLoopOutcome> {
  if (options.remote === "") {
    const headSha = git(options.repoRoot, ["rev-parse", "HEAD"]).trim()
    const baseSha = git(options.repoRoot, ["rev-parse", options.base]).trim()
    if (options.skipFfBase) {
      return { ok: true, unknown: false, conflict: false, retries: 0, headSha, baseSha, message: "" }
    }
    const localResult = fastForwardLocalBase(options)
    return { ok: localResult.ok, unknown: false, conflict: false, retries: 0, headSha, baseSha, message: localResult.message }
  }

  const remoteRef = `${options.remote}/${options.base}`
  const maxAttempts = options.isolatedNoHooks ? 1 : PUBLISH_ATTEMPTS
  let retries = 0
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const baseShaBefore = git(options.repoRoot, ["rev-parse", remoteRef]).trim()
    const pushResult = pushToRemote(options)
    const confirmed = confirmRemotePush(options, baseShaBefore, pushResult.message)
    if (confirmed.status === "landed") {
      // Bring the local base branch (and primary checkout) forward after a confirmed push so
      // post-land rebuilds and subsequent session worktrees see the newly landed commits.
      // Failures are returned explicitly so after-hooks do not rebuild stale primary code and
      // the landing report surfaces the primary state loudly (SRQ-RAT-161, SRQ-RAT-163, SRQ-RAT-164).
      let primarySync: PrimarySyncResult | undefined
      if (!options.skipFfBase) {
        try {
          primarySync = syncPrimaryCheckout({
            repoRoot: options.repoRoot,
            base: options.base,
            remote: options.remote,
            tip: confirmed.headSha,
          })
        } catch (cause) {
          primarySync = {
            ok: false,
            action: "failed",
            backupRef: "",
            warning: cause instanceof Error ? cause.message : String(cause),
          }
        }
      }
      return {
        ok: true,
        unknown: false,
        conflict: false,
        retries,
        headSha: confirmed.headSha,
        baseSha: baseShaBefore,
        message: pushResult.message,
        ...(primarySync ? { primarySync } : {}),
      }
    }
    if (confirmed.status === "unknown") {
      return { ok: false, unknown: true, conflict: false, retries, headSha: confirmed.headSha, baseSha: baseShaBefore, message: confirmed.message }
    }
    if (confirmed.status === "refused") {
      return { ok: false, unknown: false, conflict: false, retries, headSha: confirmed.headSha, baseSha: baseShaBefore, message: confirmed.message }
    }
    if (options.isolatedNoHooks) {
      return {
        ok: false,
        unknown: false,
        conflict: false,
        retries,
        headSha: confirmed.headSha,
        baseSha: baseShaBefore,
        message: `the base branch ${remoteRef} moved during push; isolated landing refuses to silently re-rebase`,
      }
    }
    if (attempt === maxAttempts) {
      return {
        ok: false,
        unknown: false,
        conflict: false,
        retries,
        headSha: confirmed.headSha,
        baseSha: baseShaBefore,
        message: `the base branch ${remoteRef} moved in every attempt (${maxAttempts} attempts)`,
      }
    }
    retries += 1
    const rebase = rebaseOntoBase({
      repoRoot: options.repoRoot,
      branch: options.branch,
      upstream: remoteRef,
      preserveBackup: true,
    })
    if (!rebase.ok) {
      return { ok: false, unknown: false, conflict: rebase.conflict, retries, headSha: confirmed.headSha, baseSha: baseShaBefore, message: rebase.message }
    }
    const record = await recordRebasedIfNeeded(options, remoteRef, originalPatches)
    if (record.error !== undefined) {
      return { ok: false, unknown: false, conflict: false, retries, headSha: confirmed.headSha, baseSha: baseShaBefore, message: record.error }
    }
    if (verifyAfterRebase) {
      const nextBaseSha = git(options.repoRoot, ["rev-parse", remoteRef]).trim()
      const hookError = verifyAfterRebase(baseShaBefore, nextBaseSha)
      if (hookError !== undefined) {
        return { ok: false, unknown: false, conflict: false, retries, headSha: git(options.repoRoot, ["rev-parse", "HEAD"]).trim(), baseSha: nextBaseSha, message: hookError }
      }
    }
  }
  return { ok: false, unknown: false, conflict: false, retries, headSha: "", baseSha: "", message: "push loop ended without outcome" }
}
