import { git } from "../hooks/git-commands.js"
import { patchIdOf, type LedgerAttribution } from "./land-attribution.js"

/**
 * Post-conflict rebase recovery for `rattorney land` (SRQ-RAT-153, SRQ-RAT-162).
 *
 * When a previous `rattorney land` aborted on a rebase conflict, it left the pre-rebase tip
 * in `refs/land-backup/<branch>`. After the developer runs `git rebase <upstream>`, resolves
 * the conflict, and re-runs `rattorney land`, this module verifies that HEAD genuinely moved
 * onto a newer upstream base from an approved backup tip, carries ledger attribution forward
 * to the rebased commits, and lets `rebaseOntoBase` reuse the backup ref instead of refusing.
 */

/** Inputs required to inspect and recover a post-conflict manual rebase. */
export interface ConflictRecoveryOptions {
  readonly repoRoot: string
  readonly upstream: string
  readonly commits: readonly string[]
  readonly backupRef: string
  readonly dryRun: boolean
  readonly commitGateEnabled: boolean
  readonly checkLedger: (sha: string) => string[] | Promise<string[]>
  readonly findLedgerEntry?: (sha: string) => LedgerAttribution | undefined | Promise<LedgerAttribution | undefined>
  readonly recordLedger?: (sha: string, attribution: LedgerAttribution) => void | Promise<void>
  readonly fallbackRequestId?: string
  readonly fallbackSessionId?: string
}

/** Outcome of inspecting `refs/land-backup/<branch>` before `checkCommits` and `rebaseOntoBase`. */
export interface ConflictRecoveryResult {
  /** Whether HEAD is a verified rebase continuation of an earlier backup ref onto a newer base. */
  readonly recovered: boolean
  /** Pre-existing backup ref commit SHA, empty when absent. */
  readonly backupSha: string
  /** Original merge-base of the backup ref against upstream when recovered. */
  readonly previousBaseSha: string
  /** Commits whose ledger approval was recovered (or would be recovered in dry-run). */
  readonly recoverableShas: ReadonlySet<string>
  /** Number of commits written to the ledger during recovery. */
  readonly attributed: number
  /** Failure reason if recording a recovered commit into the ledger failed. */
  readonly error?: string
  readonly sha?: string
}

function refSha(repoRoot: string, ref: string): string {
  try {
    return git(repoRoot, ["rev-parse", "--verify", "--quiet", ref]).trim()
  } catch {
    return ""
  }
}

function mergeBaseOf(repoRoot: string, a: string, b: string): string {
  try {
    return git(repoRoot, ["merge-base", a, b]).trim()
  } catch {
    return ""
  }
}

function isCommitAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  try {
    git(repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant])
    return true
  } catch {
    return false
  }
}

function subjectOf(repoRoot: string, sha: string): string {
  return git(repoRoot, ["log", "-1", "--format=%s", sha]).trim()
}

function singleRequestAttribution(entries: readonly LedgerAttribution[]): LedgerAttribution | undefined {
  const withRequest = entries.filter((entry) => Boolean(entry.requestId))
  if (withRequest.length === 0 || withRequest.length !== entries.length) return undefined
  const requestId = withRequest[0]?.requestId
  if (!requestId || !withRequest.every((entry) => entry.requestId === requestId)) return undefined
  return withRequest[0]
}

/**
 * Recover ledger attribution and backup-ref continuity after a manual conflict rebase.
 *
 * Refuses recovery (returning `recovered: false`) unless:
 *   1. `backupRef` exists and points to a different commit than `HEAD`,
 *   2. `merge-base(HEAD, upstream)` is strictly newer than `merge-base(backupSha, upstream)`, and
 *   3. when `commitGateEnabled`, every commit originally saved in `backupRef` was approved.
 */
export async function recoverFromBackupRef(
  options: ConflictRecoveryOptions,
): Promise<ConflictRecoveryResult> {
  const empty: ConflictRecoveryResult = {
    recovered: false,
    backupSha: "",
    previousBaseSha: "",
    recoverableShas: new Set(),
    attributed: 0,
  }
  const backupSha = refSha(options.repoRoot, options.backupRef)
  if (backupSha === "") return empty
  const headSha = refSha(options.repoRoot, "HEAD")
  if (headSha === "" || backupSha === headSha || options.commits.length === 0) {
    return { ...empty, backupSha }
  }

  const backupBase = mergeBaseOf(options.repoRoot, backupSha, options.upstream)
  const headBase = mergeBaseOf(options.repoRoot, headSha, options.upstream)
  if (
    backupBase === "" ||
    headBase === "" ||
    backupBase === headBase ||
    !isCommitAncestor(options.repoRoot, backupBase, headBase)
  ) {
    return { ...empty, backupSha }
  }

  const backupCommits = git(options.repoRoot, ["rev-list", "--reverse", `${backupBase}..${backupSha}`])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  if (backupCommits.length === 0) return { ...empty, backupSha }

  if (!options.commitGateEnabled) {
    return {
      recovered: true,
      backupSha,
      previousBaseSha: backupBase,
      recoverableShas: new Set(),
      attributed: 0,
    }
  }

  const byPatch = new Map<string, LedgerAttribution>()
  const bySubject = new Map<string, LedgerAttribution>()
  const backupAttributions: LedgerAttribution[] = []
  for (const oldSha of backupCommits) {
    if ((await options.checkLedger(oldSha)).length > 0) {
      return { ...empty, backupSha }
    }
    const entry = (await options.findLedgerEntry?.(oldSha)) ?? {}
    backupAttributions.push(entry)
    const patch = patchIdOf(options.repoRoot, oldSha)
    if (patch !== "" && !byPatch.has(patch)) byPatch.set(patch, entry)
    const subject = subjectOf(options.repoRoot, oldSha)
    if (subject !== "" && !bySubject.has(subject)) bySubject.set(subject, entry)
  }

  const shared = singleRequestAttribution(backupAttributions)
  const fallback: LedgerAttribution | undefined = options.fallbackRequestId
    ? {
        requestId: options.fallbackRequestId,
        ...(options.fallbackSessionId ? { sessionId: options.fallbackSessionId } : {}),
      }
    : undefined

  const recoverableShas = new Set<string>()
  let attributed = 0
  for (const sha of options.commits) {
    if ((await options.checkLedger(sha)).length === 0) continue
    const patch = patchIdOf(options.repoRoot, sha)
    const subject = subjectOf(options.repoRoot, sha)
    const matched =
      (patch !== "" ? byPatch.get(patch) : undefined) ??
      (subject !== "" ? bySubject.get(subject) : undefined) ??
      (options.commits.length <= backupCommits.length ? shared ?? fallback : undefined)
    if (!matched) continue

    recoverableShas.add(sha)
    if (!options.dryRun && options.recordLedger) {
      try {
        await options.recordLedger(sha, matched)
        attributed += 1
      } catch (cause) {
        return {
          recovered: true,
          backupSha,
          previousBaseSha: backupBase,
          recoverableShas,
          attributed,
          sha,
          error: `the conflict-rebased commit ${sha} could not be recorded in the ledger: ${(cause as Error).message}`,
        }
      }
    }
  }

  return {
    recovered: true,
    backupSha,
    previousBaseSha: backupBase,
    recoverableShas,
    attributed,
  }
}
