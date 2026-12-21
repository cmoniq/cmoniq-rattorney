import { execFileSync } from "node:child_process"
import { git } from "../hooks/git-commands.js"
import { gitEnvironment } from "../core/git-environment.js"

/**
 * Post-rebase ledger attribution for `rattorney land`.
 *
 * When a rebase rewrites commits onto a moved base branch, their SHAs and trees change.
 * Each rewritten commit is matched by its stable git patch-id back to the original commit
 * so it is recorded in the ledger under the original request and session before push.
 */

/** Request and session attribution stored in the ledger for one commit. */
export interface LedgerAttribution {
  readonly requestId?: string
  readonly sessionId?: string
}

/** Inputs required to record rewritten commits in the ledger after rebase. */
export interface RecordRebasedOptions {
  readonly repoRoot: string
  readonly upstream: string
  readonly originalPatches: ReadonlyMap<string, string>
  readonly fallbackRequestId?: string
  readonly fallbackSessionId?: string
  readonly isApproved: (sha: string) => boolean | Promise<boolean>
  readonly findLedgerEntry: (sha: string) => LedgerAttribution | undefined | Promise<LedgerAttribution | undefined>
  readonly recordLedger: (sha: string, attribution: LedgerAttribution) => void | Promise<void>
}

/** Summary of post-rebase ledger attribution. */
export interface RecordRebasedResult {
  readonly ok: boolean
  readonly kept: number
  readonly attributed: number
  readonly fallback: number
  /** The commit that could not be recorded, when one could not. */
  readonly sha?: string
  readonly error?: string
}

/** Compute the stable git patch-id of one commit (empty string for empty commits). */
export function patchIdOf(repoRoot: string, sha: string): string {
  const diff = git(repoRoot, ["show", "--pretty=format:", sha])
  if (diff.trim() === "") return ""
  const out = execFileSync("git", ["patch-id", "--stable"], {
    cwd: repoRoot,
    env: gitEnvironment(),
    input: diff,
    encoding: "utf8",
  })
  const firstLine = out.split("\n")[0]?.trim() ?? ""
  return firstLine.split(/\s+/)[0] ?? ""
}

/** Map each pre-rebase commit's stable patch-id to its original commit SHA. */
export function captureOriginalPatches(
  repoRoot: string,
  commits: readonly string[],
): Map<string, string> {
  const map = new Map<string, string>()
  for (const sha of commits) {
    const patch = patchIdOf(repoRoot, sha)
    if (patch !== "" && !map.has(patch)) map.set(patch, sha)
  }
  return map
}

/** Record any rebased commits missing from the ledger under their original attribution. */
export async function recordRebasedCommits(
  options: RecordRebasedOptions,
): Promise<RecordRebasedResult> {
  const commits = git(options.repoRoot, ["rev-list", "--reverse", `${options.upstream}..HEAD`])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")

  let kept = 0
  let attributed = 0
  let fallback = 0

  for (const sha of commits) {
    if (await options.isApproved(sha)) {
      kept += 1
      continue
    }

    let attribution: LedgerAttribution = {}
    const patch = patchIdOf(options.repoRoot, sha)
    const original = patch ? options.originalPatches.get(patch) : undefined
    if (original) {
      const entry = await options.findLedgerEntry(original)
      if (entry?.requestId) {
        attribution = {
          requestId: entry.requestId,
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        }
      }
    }

    if (attribution.requestId) {
      attributed += 1
    } else {
      fallback += 1
      attribution = {
        ...(options.fallbackRequestId ? { requestId: options.fallbackRequestId } : {}),
        ...(options.fallbackSessionId ? { sessionId: options.fallbackSessionId } : {}),
      }
    }

    try {
      await options.recordLedger(sha, attribution)
    } catch (cause) {
      return {
        ok: false,
        kept,
        attributed,
        fallback,
        sha,
        error: `the rebased commit ${sha} could not be recorded in the ledger: ${(cause as Error).message}`,
      }
    }
  }

  return { ok: true, kept, attributed, fallback }
}
