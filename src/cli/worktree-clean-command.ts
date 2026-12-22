import { resolve } from "node:path"
import { isClaimActive } from "../core/work-model.js"
import { CLI_REFUSED, WORKTREE_CLEANED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage } from "../logging/refusal-message.js"
import { primaryCheckoutOf as primaryCheckoutPath } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import { cleanWorktrees, DEFAULT_UNTOUCHED_AGE_MS } from "../worktree/clean-worktrees.js"
import { parseArgs, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"

/**
 * The `rattorney worktree clean` subcommand (SRQ-RAT-152, SRQ-HRN-040).
 *
 * Dry run by default; `--apply` removes safe landed, untouched session, and empty taskybara
 * worktrees while protecting dirty, ahead, claimed, active-process, and sandbox-hidden entries.
 */
export async function runWorktreeCleanCommand(
  repoRoot: string,
  argv: readonly string[],
  store?: Store,
): Promise<number> {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags } = parseArgs(rest)
  const apply = flags["apply"] === true
  const rawAge = strFlag(flags, "untouched-age")
  let untouchedMinAgeMs = DEFAULT_UNTOUCHED_AGE_MS
  if (rawAge !== undefined) {
    if (!/^\d+$/.test(rawAge)) {
      reportRefusal(
        refusalMessage({
          verdict: `REFUSED: --untouched-age expects a non-negative integer number of seconds, got "${rawAge}".`,
          cause: "Only whole seconds (0 or greater) are accepted for the untouched worktree age threshold.",
          wayOut: "  rattorney worktree clean [--apply] [--untouched-age 3600] [--path <dir>] [--json]",
        }),
        CLI_REFUSED,
      )
      return 2
    }
    untouchedMinAgeMs = Number(rawAge) * 1000
  }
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
  const result = cleanWorktrees({
    repoRoot: primary,
    apply,
    isClaimed: (path) => claimed.has(resolve(path)),
    untouchedMinAgeMs,
    currentWorktree: repoRoot,
    ...(targetPath ? { targetPaths: new Set([resolve(targetPath)]) } : {}),
  })
  const removedPaths = result.entries.filter((e) => e.removed).map((e) => e.path)
  const keptEntries = result.entries
    .filter((e) => !e.removed)
    .map((e) => ({ path: e.path, reason: e.reason || "dry-run" }))
  getLogger().info(WORKTREE_CLEANED, {
    repo: primary,
    apply,
    removed: removedPaths.length,
    kept: keptEntries.length,
    removedPaths,
    keptEntries,
  })
  if (json) {
    printResult(JSON.stringify({ apply, ...result }, null, 2))
    return 0
  }
  const lines = result.entries.map((entry) =>
    entry.removed
      ? `Removed [${entry.category ?? "landed"}]: ${entry.path} (branch ${entry.branch})`
      : entry.reason === ""
        ? `Would remove [${entry.category ?? "landed"}]: ${entry.path} (branch ${entry.branch})`
        : `Kept: ${entry.path} (branch ${entry.branch || "detached HEAD"}) - ${entry.reason}`,
  )
  printResult(
    lines.length > 0
      ? `${apply ? "Cleaned" : "Dry run of"} the linked worktrees:\n${lines.join("\n")}`
      : "There is no linked worktree to inspect.",
  )
  return 0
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
