import type { Store } from "../store/types.js"
import {
  gitCommitApprove,
  gitCommitShow,
  gitIsCommitApproved,
  gitIsTreeApproved,
  gitRecordApprovedCommit,
} from "../hooks/git.js"
import { getCommitLedgerEntry } from "../hooks/ledger.js"
import { runInCheckout } from "../store/offline/checkout-context.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"
import { printWithMarks } from "./context-output.js"
import { commitPlan } from "../core/context-plans.js"
import { printResult, reportRefusal, causeOf } from "../logging/output.js"
import { failedRefusal, missingFlagRefusal } from "../logging/refusal-message.js"
import { COMMIT_REFUSED } from "../logging/events.js"

/**
 * The `rattorney commit` command group.
 *
 * The group is the face of the commit gate: it shows the diff a request covers, binds the
 * approval of that diff, records an approved commit in the ledger, and reads back what the
 * ledger holds for a commit.
 */

/** Run the `commit` command group. */
export async function runCommitCommand(
  sub: string | undefined,
  argv: string[],
  deps: { store: Store },
): Promise<number> {
  const { flags, positional } = parseArgs(argv)
  const cwd = strFlag(flags, "repo") || process.cwd()
  return await runInCheckout(cwd, () => runCommitSubcommand(sub, flags, positional, cwd, deps))
}

/** Dispatch one validated `rattorney commit` subcommand inside the target checkout's locker. */
async function runCommitSubcommand(
  sub: string | undefined,
  flags: Record<string, string | boolean>,
  positional: string[],
  cwd: string,
  deps: { store: Store },
): Promise<number> {
  // The level model refused the words it does not know before the dispatch: an unknown flag
  // is a mistake, not an approval, and `commit approve --help` prints the usage of the level
  // instead of binding the whole index of the repository as the approved content.
  if (sub === "show") {
    printResult(gitCommitShow(cwd, positional, { requestId: strFlag(flags, "request") }))
    return 0
  }
  if (sub === "approve") {
    const fromSha = strFlag(flags, "from")
    // The approval covers the paths it names. An approval without paths would cover the whole
    // index - the workaround for a deletion - so it has to be asked for on purpose. The
    // approval of a landing names the tree of an existing commit: its content comes from that
    // commit, not from an index, so it needs no path.
    if (positional.length === 0 && !boolFlag(flags, "all") && !fromSha) {
      reportRefusal(
        missingFlagRefusal("commit approve", "--all", "Name the paths the approval covers, or pass --all on purpose.", "  rattorney commit approve --all"), COMMIT_REFUSED)
      return 2
    }
    const requestId = strFlag(flags, "request")
    const res = await gitCommitApprove(deps.store, cwd, positional, {
      requestId,
      sessionId:
        strFlag(flags, "session") || process.env.RATTORNEY_SESSION_ID || process.env.OPENCODE_SESSION_ID,
      allowUnvalidated: Boolean(flags["allow-unvalidated"]),
      fromSha,
    })
    const confirmation = fromSha
      ? `Approved tree ${res.tree} of commit ${fromSha.slice(0, 8)} in ${res.repo}`
      : `Approved tree ${res.tree} for ${res.paths.length} path(s) in ${res.repo}`
    // Without a request there is no origin to name, so the approval carries no section.
    if (!requestId) {
      printResult(confirmation)
      return 0
    }
    printWithMarks(commitPlan(requestId), confirmation)
    return 0
  }
  if (sub === "attest") {
    const res = await gitRecordApprovedCommit(deps.store, cwd, {
      sha: strFlag(flags, "sha"),
      requestId: strFlag(flags, "request"),
      sessionId:
        strFlag(flags, "session") || process.env.RATTORNEY_SESSION_ID || process.env.OPENCODE_SESSION_ID,
    })
    printResult(`Recorded commit ${res.sha.slice(0, 8)} (tree ${res.tree.slice(0, 8)}) in ledger for ${res.repo}`)
    return 0
  }
  if (sub === "check-ledger") {
    const sha = strFlag(flags, "sha")
    if (await gitIsCommitApproved(deps.store, cwd, sha)) return 0
    // The ledger is content-addressed: a rewritten SHA still matches its tree.
    return (await gitIsTreeApproved(deps.store, cwd, sha)) ? 0 : 1
  }
  if (sub === "check-tree") {
    const tree = strFlag(flags, "tree")
    if (!tree) {
      reportRefusal(missingFlagRefusal("commit check-tree", "--tree <sha>", "The command was called without the tree it checks.", "  rattorney commit check-tree --tree <sha>"), COMMIT_REFUSED)
      return 2
    }
    let held: boolean
    try {
      held = await deps.store.isTreeApprovedAnywhere(tree)
    } catch (err) {
      // The question could not be answered - the ledger was not asked. The answer is not
      // "no": the caller has to tell "not held" and "not asked" apart.
      reportRefusal(
        failedRefusal("asking the ledger", err instanceof Error ? err.message : String(err)),
        COMMIT_REFUSED,
        causeOf(err),
      )
      return 2
    }
    if (held) printResult(`The ledger holds the tree ${tree}`)
    return held ? 0 : 1
  }
  if (sub === "ledger-entry") {
    const sha = strFlag(flags, "sha")
    const entry = await getCommitLedgerEntry(deps.store, cwd, sha)
    // A commit the ledger does not hold is an answer, not a refusal: the landing asks for
    // every commit it rewrites, and while the board is down none of them is there yet.
    if (!entry) return 1
    // One field per line, so a script can read the value it needs without parsing prose.
    if (entry.requestId) printResult(`request ${entry.requestId}`)
    if (entry.sessionId) printResult(`session ${entry.sessionId}`)
    return 0
  }
  // Every subcommand of the commit group is answered above: the level model refuses a word the
  // commit group does not know before the dispatch.
  return 2
}
