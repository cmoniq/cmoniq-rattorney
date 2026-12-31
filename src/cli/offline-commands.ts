import type { CachedRemoteStore } from "../store/cached-remote.js"
import { unwrapCachedRemoteStore } from "../store/split-store.js"
import type { Store } from "../store/types.js"
import { outboxKey } from "../store/offline/outbox.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"
import { printResult, reportRefusal, causeOf } from "../logging/output.js"
import { usageRefusal, unknownValueRefusal, failedRefusal, missingFlagRefusal } from "../logging/refusal-message.js"
import { OFFLINE_REFUSED } from "../logging/events.js"

/**
 * The offline commands of the tool: `rattorney sync` and `rattorney conflict`.
 *
 * The commands need the store with the cache: without it there is nothing to sync and
 * nothing to decide, so the tool says so instead of pretending.
 */
export async function runOfflineCommand(
  group: string,
  sub: string | undefined,
  rest: string[],
  store: Store,
): Promise<number> {
  const cached = unwrapCachedRemoteStore(store)
  if (!cached) {
    reportRefusal(
      missingFlagRefusal("offline sync", "the offline cache", "The offline cache is not enabled - set offline_cache = true in the config file (or RATTORNEY_OFFLINE_CACHE=1)."), OFFLINE_REFUSED)
    return 2
  }
  if (group === "sync") {
    const syncArgs = sub === undefined ? rest : [sub, ...rest]
    const { flags } = parseArgs(syncArgs)
    return await runSyncCommand(cached, flags)
  }
  const { flags } = parseArgs(rest)
  return await runConflictCommand(cached, sub, flags)
}

/**
 * `rattorney sync` - pull the remote server and hand the queued writes over.
 *
 * The command is the one moment the session looks for the remote server: the pull replaces the
 * snapshot, the replay hands the writes of the outbox to the remote server in the order they were
 * made. A write the remote server refuses is parked with both versions - the command says so and
 * names the conflict.
 */
async function runSyncCommand(
  store: CachedRemoteStore,
  flags: Record<string, string | boolean>,
): Promise<number> {
  const dryRun = boolFlag(flags, "dry-run")
  let report
  try {
    report = await store.sync({ dryRun })
  } catch (err) {
    reportRefusal(
      failedRefusal("the offline sync", err instanceof Error ? err.message : String(err)),
      OFFLINE_REFUSED,
      causeOf(err),
    )
    return 1
  }
  if (boolFlag(flags, "as-json")) {
    printResult(JSON.stringify(report, null, 2))
    return report.pending > 0 || report.parked > 0 || report.rejected > 0 ? 1 : 0
  }
  if (dryRun) {
    printResult(`Dry run: ${report.outcomes.length} queued write(s) would be handed to the remote server.`)
    for (const outcome of report.outcomes) {
      printResult(`  ${outcome.db}/${outcome.recordId}`)
    }
    return 0
  }
  for (const pulled of report.pulled) {
    printResult(`pulled ${pulled.db}: ${pulled.count} record(s)`)
  }
  for (const outcome of report.outcomes) {
    const reason = outcome.reason ? ` - ${outcome.reason}` : ""
    // The id is the one the resolution takes, so it can be copied from this line.
    printResult(`${outcome.state} ${outboxKey(outcome.db, outcome.recordId)}${reason}`)
  }
  const parked = report.outcomes.filter((outcome) => outcome.state === "parked")
  if (parked.length > 0) {
    printResult("")
    printResult(`${parked.length} conflict(s) wait for a decision (rattorney conflict list).`)
  }
  return report.pending > 0 || report.parked > 0 || report.rejected > 0 ? 1 : 0
}

/**
 * `rattorney conflict list` and `rattorney conflict resolve` - the decision about a write
 * the remote server refused.
 *
 * The park is local to the checkout (the remote server cannot hold a conflict document without a
 * new operation, and a board that cannot be changed must not be touched): the command
 * therefore works on the outbox of this checkout, and the id it prints is the one the
 * resolution takes.
 */
async function runConflictCommand(
  store: CachedRemoteStore,
  sub: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (sub === undefined) {
    reportRefusal(usageRefusal("conflict", "rattorney conflict <list|resolve> [options]"), OFFLINE_REFUSED)
    return 2
  }
  if (sub === "list") {
    const conflicts = store.listConflicts()
    if (boolFlag(flags, "as-json")) {
      printResult(
        JSON.stringify(
          conflicts.map((entry) => ({
            id: outboxKey(entry.db, entry.recordId),
            db: entry.db,
            recordId: entry.recordId,
            reason: entry.reason,
            base: entry.base,
            boardRev: entry.conflict?.boardRev,
            at: entry.conflict?.at,
            session: entry.conflict?.session,
          })),
          null,
          2,
        ),
      )
      return conflicts.length > 0 ? 1 : 0
    }
    if (conflicts.length === 0) {
      printResult("No parked conflict: every refused write was decided.")
      return 0
    }
    for (const entry of conflicts) {
      printResult(`${outboxKey(entry.db, entry.recordId)}`)
      printResult(`  reason:   ${entry.reason ?? "unknown"}`)
      printResult(`  base:     ${entry.base}`)
      if (entry.conflict?.boardRev) printResult(`  remote rev: ${entry.conflict.boardRev}`)
      if (entry.conflict?.at) printResult(`  at:       ${entry.conflict.at}`)
      if (entry.conflict?.session) printResult(`  session:  ${entry.conflict.session}`)
    }
    printResult("")
    printResult("Resolve one with: rattorney conflict resolve --id <id> --keep remote|local")
    return 1
  }
  if (sub === "resolve") {
    const id = strFlag(flags, "id")
    const keep = strFlag(flags, "keep")
    const validKeep = keep === "remote" || keep === "local" || keep === "board" || keep === "client"
    if (!id || !validKeep) {
      reportRefusal(usageRefusal("conflict resolve", "rattorney conflict resolve --id <db/document> --keep remote|local"), OFFLINE_REFUSED)
      return 2
    }
    const result = await store.resolveConflict(id, keep)
    if (result.ok) printResult(result.message)
    else reportRefusal(failedRefusal("resolving the conflict", result.message), OFFLINE_REFUSED)
    return result.ok ? 0 : 1
  }
  reportRefusal(unknownValueRefusal("conflict subcommand", sub ?? "", ["list", "resolve"]), OFFLINE_REFUSED)
  return 2
}
