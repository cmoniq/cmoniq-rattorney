import { basename, resolve } from "node:path"
import { isClaimActive } from "../core/work-model.js"
import { CLI_REFUSED, WORKTREE_CLEANED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage } from "../logging/refusal-message.js"
import { primaryCheckoutOf as primaryCheckoutPath } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import {
  cleanWorktrees,
  DEFAULT_ATTENTION_AGE_MS,
  DEFAULT_UNTOUCHED_AGE_MS,
  type WorktreeAttentionEntry,
} from "../worktree/clean-worktrees.js"
import { defaultSessionActivityDir, forgetIdleSessions, readSessionIdleMs } from "../worktree/session-activity.js"
import { readWorktreeSession } from "../worktree/worktree-session.js"
import { parseArgs, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"

const UUID_BASENAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHORT_WORKTREE_ID_LENGTH = 8
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_MINUTE = 60
const WORKTREE_ATTENTION_WAY_OUT = "rattorney worktree clean"

/** Compact label for a worktree path: first 8 hex chars for UUID session directories, else basename. */
function shortWorktreeLabel(path: string): string {
  const name = basename(path)
  return UUID_BASENAME.test(name) ? name.slice(0, SHORT_WORKTREE_ID_LENGTH) : name
}

/** Short human-readable summary of all stale protected worktrees needing attention. */
function formatAttentionSummary(entries: readonly WorktreeAttentionEntry[]): string {
  const items = entries.map((entry) => {
    const label = shortWorktreeLabel(entry.path)
    const processMatch = entry.kind === "stale-process" ? /^process (\d+)\b/.exec(entry.reason) : null
    const why =
      processMatch !== null
        ? `process ${processMatch[1]}`
        : entry.kind === "stale-dirty"
          ? "dirty"
          : entry.kind === "stale-unlanded"
            ? "unlanded"
            : entry.reason
    const idle =
      entry.idleSeconds >= SECONDS_PER_HOUR
        ? `idle ${Math.round(entry.idleSeconds / SECONDS_PER_HOUR)} h`
        : `idle ${Math.round(entry.idleSeconds / SECONDS_PER_MINUTE)} m`
    return `${label} (${why}, ${idle})`
  })
  const count = entries.length
  return `${count} ${count === 1 ? "worktree needs" : "worktrees need"} attention: ${items.join(", ")}`
}

/** Parse a non-negative integer seconds flag into milliseconds, returning undefined on invalid input. */
function parseSecondsFlag(flagName: string, raw: string | undefined, defaultMs: number): number | undefined {
  if (raw === undefined) return defaultMs
  if (!/^\d+$/.test(raw)) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: ${flagName} expects a non-negative integer number of seconds, got "${raw}".`,
        cause: `Only whole seconds (0 or greater) are accepted for ${flagName}.`,
        wayOut: "  rattorney worktree clean [--apply] [--untouched-age 3600] [--attention-age 21600] [--fail-on-attention] [--path <dir>] [--json]",
      }),
      CLI_REFUSED,
    )
    return undefined
  }
  return Number(raw) * 1000
}

/**
 * The `rattorney worktree clean` subcommand (SRQ-RAT-152, SRQ-HRN-040).
 *
 * Dry run by default; `--apply` removes safe landed, merged-in-base, untouched session,
 * and empty taskybara worktrees while protecting dirty, ahead, claimed, active-process,
 * running-session, and sandbox-hidden entries and surfacing stale protected entries in
 * `needsAttention`.
 */
export async function runWorktreeCleanCommand(
  repoRoot: string,
  argv: readonly string[],
  store?: Store,
): Promise<number> {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags } = parseArgs(rest)
  const apply = flags["apply"] === true
  const failOnAttention = flags["fail-on-attention"] === true
  const untouchedMinAgeMs = parseSecondsFlag("--untouched-age", strFlag(flags, "untouched-age"), DEFAULT_UNTOUCHED_AGE_MS)
  if (untouchedMinAgeMs === undefined) return 2
  const attentionMinAgeMs = parseSecondsFlag("--attention-age", strFlag(flags, "attention-age"), DEFAULT_ATTENTION_AGE_MS)
  if (attentionMinAgeMs === undefined) return 2
  const targetPath = strFlag(flags, "path")
  if (store === undefined) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the clean of the worktrees needs the task records.",
        cause: "Without the records of the tasks the command cannot tell whether a task claims a worktree.",
        wayOut: "  rattorney worktree clean --apply",
      }),
      CLI_REFUSED,
    )
    return 1
  }
  const primary = primaryCheckoutPath(repoRoot) ?? repoRoot
  const claimed = await claimedWorktreePaths(store)
  const activityDir = defaultSessionActivityDir()
  const result = cleanWorktrees({
    repoRoot: primary,
    apply,
    isClaimed: (path) => claimed.has(resolve(path)),
    untouchedMinAgeMs,
    attentionMinAgeMs,
    sessionIdleMs: (path) => {
      const session = readWorktreeSession(path)
      return session === "" ? undefined : readSessionIdleMs(activityDir, session)
    },
    currentWorktree: repoRoot,
    ...(targetPath ? { targetPaths: new Set([resolve(targetPath)]) } : {}),
  })
  if (apply) forgetIdleSessions(activityDir, untouchedMinAgeMs)
  const removedPaths = result.entries.filter((e) => e.removed).map((e) => e.path)
  const keptEntries = result.entries
    .filter((e) => !e.removed)
    .map((e) => ({ path: e.path, reason: e.reason || "dry-run" }))
  getLogger().info(WORKTREE_CLEANED, {
    repo: primary,
    apply,
    removed: removedPaths.length,
    kept: keptEntries.length,
    needsAttention: result.needsAttention.length,
    removedPaths,
    keptEntries,
  })
  const exitCode = failOnAttention && result.needsAttention.length > 0 ? 1 : 0
  if (json) {
    const attentionMeta =
      result.needsAttention.length > 0
        ? {
            reason: formatAttentionSummary(result.needsAttention),
            wayOut: WORKTREE_ATTENTION_WAY_OUT,
          }
        : {}
    printResult(JSON.stringify({ apply, ...result, ...attentionMeta }, null, 2))
    return exitCode
  }
  const lines = result.entries.map((entry) =>
    entry.removed
      ? `Removed [${entry.category ?? "landed"}]: ${entry.path} (branch ${entry.branch})`
      : entry.reason === ""
        ? `Would remove [${entry.category ?? "landed"}]: ${entry.path} (branch ${entry.branch})`
        : `Kept: ${entry.path} (branch ${entry.branch || "detached HEAD"}) - ${entry.reason}`,
  )
  for (const attn of result.needsAttention) {
    lines.push(
      `Attention [${attn.kind}]: ${attn.path} (branch ${attn.branch}, idle ${Math.round(attn.idleSeconds / 60)}m) - ${attn.reason}`,
    )
  }
  printResult(
    lines.length > 0
      ? `${apply ? "Cleaned" : "Dry run of"} the linked worktrees:\n${lines.join("\n")}`
      : "There is no linked worktree to inspect.",
  )
  return exitCode
}

/** The resolved paths of worktrees actively claimed by a task. */
async function claimedWorktreePaths(store: Store): Promise<Set<string>> {
  const docs = await store.listTasks({ statuses: ["ongoing", "open", "blocked"] })
  const paths = new Set<string>()
  const nowMs = Date.now()
  for (const doc of docs) {
    const claim = doc.value.claim
    if (!isClaimActive(claim, nowMs)) continue
    if (claim?.worktree) paths.add(resolve(claim.worktree))
  }
  return paths
}
