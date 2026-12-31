import type { Store } from "../store/types.js"
import {
  gitCommitApprove,
  gitCommitShow,
  gitIsCommitApproved,
  gitIsTreeApproved,
  gitRecordApprovedCommit,
} from "../hooks/git.js"
import { git } from "../hooks/git-commands.js"
import { getCommitLedgerEntry } from "../hooks/ledger.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"
import { printWithMarks } from "./context-output.js"
import { commitPlan } from "../core/context-plans.js"
import { printResult, reportRefusal, causeOf } from "../logging/output.js"
import { failedRefusal, missingFlagRefusal, refusalMessage } from "../logging/refusal-message.js"
import { COMMIT_REFUSED } from "../logging/events.js"
import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"

/** Maximum staged paths listed in a bare `commit approve` refusal. */
const MAX_SHOWN_STAGED_PATHS = 20

/** Currently staged paths in `cwd`, or an empty list if `cwd` is not a readable git checkout. */
function readStagedPaths(cwd: string): string[] {
  try {
    return git(cwd, ["diff", "--cached", "--name-only"])
      .split("\n")
      .map((entry) => entry.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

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
  return await runCommitSubcommand(sub, flags, positional, cwd, deps)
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
    const useAll = boolFlag(flags, "all")
    const useStaged = boolFlag(flags, "staged")
    if (useStaged && (positional.length > 0 || useAll || fromSha)) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: rattorney commit approve --staged cannot be combined with paths, --all, or --from.",
          cause: "Pass only one approval target: explicit paths, --staged, --all, or --from <sha>.",
          wayOut: "  rattorney commit approve --staged",
        }),
        COMMIT_REFUSED,
      )
      return 2
    }
    // The approval covers the paths it names. An approval without paths would cover the whole
    // index - the workaround for a deletion - so it has to be asked for on purpose. `--staged`
    // explicitly approves the current index tree and records every staged path. The approval of
    // a landing names the tree of an existing commit, so it needs no path.
    if (positional.length === 0 && !useAll && !useStaged && !fromSha) {
      const staged = readStagedPaths(cwd)
      const wayOutLines = ["  rattorney commit approve --staged", "  rattorney commit approve --all"]
      if (staged.length > 0) {
        wayOutLines.push(
          `Currently staged (${staged.length}):`,
          ...staged.slice(0, MAX_SHOWN_STAGED_PATHS).map((p) => `  ${p}`),
          ...(staged.length > MAX_SHOWN_STAGED_PATHS ? [`  ... (${staged.length - MAX_SHOWN_STAGED_PATHS} more)`] : []),
        )
      }
      reportRefusal(
        missingFlagRefusal(
          "commit approve",
          "paths, --staged, or --all",
          "Name the paths the approval covers, pass --staged for currently staged files, or pass --all on purpose.",
          wayOutLines.join("\n"),
        ),
        COMMIT_REFUSED,
      )
      return 2
    }
    let approvePaths = positional
    let precomputed: { readonly tree: string } | undefined
    if (useStaged) {
      const staged = readStagedPaths(cwd)
      if (staged.length === 0) {
        reportRefusal(
          refusalMessage({
            verdict: "REFUSED: rattorney commit approve --staged found no staged paths.",
            cause: "The Git index has no staged changes to approve.",
            wayOut: "  git add -- <paths> && rattorney commit approve --staged",
          }),
          COMMIT_REFUSED,
        )
        return 2
      }
      approvePaths = staged
      precomputed = { tree: git(cwd, ["write-tree"]).trim() }
    }
    const requestId = strFlag(flags, "request")
    const res = await gitCommitApprove(deps.store, cwd, approvePaths, {
      requestId,
      sessionId:
        strFlag(flags, "session") || agentSessionOf() || undefined,
      allowUnvalidated: Boolean(flags["allow-unvalidated"]),
      fromSha,
      precomputed,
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
        strFlag(flags, "session") || agentSessionOf() || undefined,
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
    // every commit it rewrites, and while the remote server is down none of them is there yet.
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
