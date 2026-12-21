import { execFileSync } from "node:child_process"
import { landBranch } from "../land/land-branch.js"
import type { LedgerAttribution } from "../land/land-attribution.js"
import { approvalEntryOf, queuedApprovalOf, queuedApprovals } from "../land/land-approval.js"
import { isDocumentationWarningEnabled } from "../land/land-documentation.js"
import { decideLandMode, type LandMode } from "../land/land-mode.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import { releaseStatusReport } from "../core/release-command.js"
import { landHooksOf } from "./land-hooks.js"
import { landReportLines } from "./land-report-output.js"
import { pipelineWaitOf } from "./land-pipeline.js"
import { git } from "../hooks/git-commands.js"
import { gitCommonDir, gitRepoRoot } from "../hooks/git-checkout.js"
import { gitIsCommitApproved, gitIsTreeApproved, gitRecordApprovedCommit } from "../hooks/git-approval.js"
import { CachedRemoteStore } from "../store/cached-remote.js"
import { runInCheckout } from "../store/offline/checkout-context.js"
import { isCommitFormatEnabled, isCommitGateEnabled, runCommitMsgHook } from "../hooks/commit-msg.js"
import { readWorktreeFacts } from "../hooks/git-context.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage } from "../logging/refusal-message.js"
import type { QueuedApproval, Store } from "../store/types.js"
import { parseArgs } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"

/**
 * The `rattorney land` command (SRQ-RAT-153).
 *
 * The command lands the branch of the checkout into its base branch. The checks run first,
 * the rebase keeps a backup ref, the publishing never forces, and the housekeeping writes the
 * ref that marks the landing.
 */

/** The base branch of a landing when the caller names none. */
const DEFAULT_BASE = "main"

/** The remote of a landing when the caller names none. */
const DEFAULT_REMOTE = "origin"

/** The stamp of a landing in the name of its ref. */
function stampOf(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-")
}

/** The remotes of a repository. */
function remotesOf(repoRoot: string): string[] {
  try {
    return git(repoRoot, ["remote"])
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
  } catch {
    return []
  }
}

/**
 * Land from a linked worktree only.
 */
export async function runLandCommand(argv: readonly string[], store: Store): Promise<number> {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags, positional } = parseArgs(rest)
  if (positional.length > 0) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the landing takes no positional arguments, but got ${positional.length}.`,
        cause: positional.map((word) => `  ${word}`).join("\n"),
        wayOut: "  rattorney land [--base <branch>] [--remote <name>] [--local] [--dry-run] [--json]",
      }),
      CLI_REFUSED,
    )
    return 2
  }

  let repoRoot = ""
  try {
    repoRoot = gitRepoRoot(process.cwd())
  } catch {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the landing runs inside a repository.",
        cause: `The directory ${process.cwd()} is not a repository.`,
        wayOut: "  cd into the worktree of the branch and land it:\n    rattorney land",
      }),
      CLI_REFUSED,
    )
    return 1
  }

  const base = typeof flags["base"] === "string" ? flags["base"] : DEFAULT_BASE
  const local = flags["local"] === true
  const named = typeof flags["remote"] === "string" ? flags["remote"] : ""
  const remotes = remotesOf(repoRoot)
  const candidate = local ? "" : named !== "" ? named : remotes.includes(DEFAULT_REMOTE) ? DEFAULT_REMOTE : ""

  const ledgerBin = process.env["RATTORNEY_LEDGER_BIN"]?.trim() || ""

  // The caller may name the mode; when it names none, the remote is asked (SRQ-RAT-161).
  const decision =
    local || named !== ""
      ? { mode: (candidate === "" ? "local" : "online") as LandMode, remote: candidate, problems: [] }
      : decideLandMode({
          repoRoot,
          remote: candidate,
          base,
          offlineCacheEnabled: holdsApprovalsOffline(store, ledgerBin !== ""),
        })
  if (decision.problems.length > 0) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the landing needs a remote that answers or the offline cache of rattorney.",
        cause: decision.problems.join("\n"),
        wayOut: [
          "  The offline cache is not enabled - the approval of a commit has nowhere to wait:",
          "    rattorney config set store.offline_cache true",
          "    RATTORNEY_OFFLINE_CACHE=1          (for this run)",
          "  Then run the command again, or land on the local base branch with:",
          `    rattorney land --base ${base} --local`,
        ].join("\n"),
      }),
      CLI_REFUSED,
    )
    return 1
  }
  const remote = decision.remote

  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
  const facts = readWorktreeFacts(repoRoot)
  const isPrimaryCheckout = facts?.isPrimaryCheckout ?? true

  const requestId = typeof flags["request"] === "string" ? flags["request"] : undefined
  const sessionId = typeof flags["session"] === "string" ? flags["session"] : undefined
  const landedRefPrefix =
    typeof flags["landed-ref-prefix"] === "string" ? flags["landed-ref-prefix"] : undefined
  const skipFfBase = flags["no-ff-base"] === true

  // The gate of the ledger runs in every mode: the local base branch is published like the
  // remote one, so the commits it takes have to be approved there too (SRQ-RAT-162).
  const commitGateEnabled = ledgerBin !== "" ? true : isCommitGateEnabled(repoRoot)

  // The queued writes go to the board before the landing publishes: the push asks the board
  // whether it holds the approval of the commits, and the approval of a commit made while
  // the board was down still waits in the outbox (SRQ-RAT-161).
  const replay =
    decision.mode === "online"
      ? await sendQueuedWrites(store, repoRoot, flags["dry-run"] === true)
      : { sent: 0 }

  // The wait for the pipeline happens only when the user turned the feature on (SRQ-RAT-166).
  const pipelineWait = pipelineWaitOf(repoRoot, remote)

  // The commands of the repository around its landings come from the repository itself
  // (SRQ-RAT-153, SRQ-RAT-161). A file that cannot be read refuses the landing.
  const hooksOf = landHooksOf(repoRoot)
  if (hooksOf.refusal !== "") {
    reportRefusal(hooksOf.refusal, CLI_REFUSED)
    return 1
  }
  const hooks = hooksOf.hooks

  // The primary checkout is read before the landing, because the landing may remove the worktree.
  const primary = primaryCheckoutOf(repoRoot)

  // The release status is read before the landing, because the landing may remove the worktree
  // that holds the tools (SRQ-RAT-183). The landing names the tools and creates nothing.
  const release = releaseStatusReport(repoRoot)

  // Memoize offline queued approvals for the duration of this landing run so multi-commit
  // branches do not rescan every checkout outbox on each commit; invalidated on write.
  let cachedQueued: readonly QueuedApproval[] | undefined
  const getQueued = (): readonly QueuedApproval[] => {
    cachedQueued ??= queuedApprovals(store)
    return cachedQueued
  }

  const result = await runInCheckout(repoRoot, () =>
    landBranch({
      repoRoot,
      ...(primary ? { primaryRoot: primary } : {}),
      worktreePath: repoRoot,
      branch,
      base,
      remote,
      dryRun: flags["dry-run"] === true,
      // Keep interactive session worktrees open on the new base SHA unless `--finish` is passed.
      keepWorktree: flags["finish"] !== true && (flags["keep-worktree"] === true ||
        (primary !== undefined && branch.startsWith("session/") && repoRoot === primary + "." + branch.slice("session/".length))),
      isPrimaryCheckout,
      commitFormatEnabled: ledgerBin !== "" ? false : isCommitFormatEnabled(repoRoot),
      documentationWarningEnabled: isDocumentationWarningEnabled(repoRoot),
      commitGateEnabled,
      checkCommitFormat: (sha) => problemsOfTheHeaderCheck(repoRoot, sha),
      checkLedger: (sha) => problemsOfTheLedgerCheck(store, repoRoot, sha, ledgerBin, getQueued),
      pipelineWait,
      hooks,
      requestId,
      sessionId,
      landedRefPrefix,
      skipFfBase,
      findLedgerEntry: async (sha) => {
        if (ledgerBin !== "") {
          const entry = findLedgerViaBin(ledgerBin, repoRoot, sha)
          if (entry) return entry
          // The approval rattorney queued itself carries the attribution too.
          const queued = queuedApprovalOf(store, repoRoot, sha, getQueued())
          return queued ? { requestId: queued.requestId, sessionId: queued.sessionId } : undefined
        }
        const entry = await approvalEntryOf(store, repoRoot, sha, getQueued())
        return entry ? { requestId: entry.requestId, sessionId: entry.sessionId } : undefined
      },
      recordLedger: async (sha, attribution) => {
        cachedQueued = undefined
        if (ledgerBin !== "") {
          recordLedgerViaBin(ledgerBin, repoRoot, sha, attribution)
          return
        }
        await gitRecordApprovedCommit(store, repoRoot, {
          sha,
          requestId: attribution.requestId,
          sessionId: attribution.sessionId,
        })
      },
      stamp: stampOf(new Date()),
    }),
  )

  if (json) {
    printResult(
      JSON.stringify(
        { branch, base, remote, mode: decision.mode, replayedWrites: replay.sent, ...result },
        null,
        2,
      ),
    )
    if (result.unknown) return 3
    return result.ok || result.dryRun ? 0 : 1
  }
  if (result.dryRun) {
    printResult(
      [
        `DRY RUN: nothing is changed. The branch ${branch} would be rebased onto ${result.upstream} and landed in ${base}.`,
        `The commits that would land: ${result.commits.length > 0 ? result.commits.join(", ") : "none"}`,
      ].join("\n"),
    )
    return 0
  }
  if (result.unknown) {
    reportRefusal(
      refusalMessage({
        verdict: `UNKNOWN ${result.landedSha}`,
        cause: result.problems.join("\n"),
        wayOut: `  git fetch ${remote} ${base} && git log --oneline ${remote}/${base} -5`,
      }),
      CLI_REFUSED,
    )
    return 3
  }
  if (!result.ok) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the branch ${branch} was not landed.`,
        cause: result.problems.join("\n"),
        wayOut: `  rattorney land --base ${base}${remote === "" ? " --local" : ` --remote ${remote}`}`,
      }),
      CLI_REFUSED,
    )
    return 1
  }
  printResult(
    landReportLines({ branch, base, result, replay, remote, candidate, primary, ...release }).join("\n"),
  )
  return 0
}

/** The problems of the commit-msg header check of a commit. */
function problemsOfTheHeaderCheck(repoRoot: string, sha: string): string[] {
  const outcome = runCommitMsgHook(repoRoot, { commitSha: sha })
  if (outcome.exitCode === 0) return []
  const text = `${outcome.stderr ?? ""}${outcome.stdout ?? ""}`.trim()
  return [text === "" ? `the commit-msg gate refused the commit (exit code ${outcome.exitCode})` : text]
}

/**
 * The problems of the ledger check of a commit.
 *
 * The ledger of the board answers first - through the store, or through the binary that
 * stands for it. The approval rattorney queued itself answers after it: it is an approval
 * rattorney holds, whether or not it has reached the board yet (SRQ-RAT-162).
 */
async function problemsOfTheLedgerCheck(
  store: Store,
  repoRoot: string,
  sha: string,
  ledgerBin: string,
  getQueued: () => readonly QueuedApproval[],
): Promise<string[]> {
  const problems =
    ledgerBin !== ""
      ? checkLedgerViaBin(ledgerBin, repoRoot, sha)
      : await problemsOfTheLedgerOfBoard(store, repoRoot, sha)
  if (problems.length === 0) return []
  if (queuedApprovalOf(store, repoRoot, sha, getQueued())) return []
  return problems
}

/**
 * The problems of the ledger of the board for a commit.
 *
 * A board that cannot be reached and a cache that holds no ledger of this repository leave
 * the question open - the approval rattorney queued itself may still be the one it holds.
 */
async function problemsOfTheLedgerOfBoard(
  store: Store,
  repoRoot: string,
  sha: string,
): Promise<string[]> {
  try {
    if (await gitIsCommitApproved(store, repoRoot, sha)) return []
    if (await gitIsTreeApproved(store, repoRoot, sha)) return []
  } catch {
    // The board is unreachable and the cache holds no ledger of this repository.
  }
  return ["neither the ledger of the board nor the queued approvals of rattorney hold an approval for it"]
}

/**
 * Whether rattorney can prove the approval of a commit while the board is down.
 *
 * The offline cache holds the approvals of the machine, and the ledger of the board is out
 * of reach while it is down. A store without a cache can only prove an approval while the
 * board answers - so the landing on the local base branch needs the cache. A ledger that a
 * binary holds answers on its own.
 */
function holdsApprovalsOffline(store: Store, ledgerViaBin: boolean): boolean {
  return ledgerViaBin || store instanceof CachedRemoteStore
}

/**
 * Send the writes that rattorney queued to the board, before the landing publishes.
 *
 * An approval made while the board was down waits in the outbox of its checkout, and the
 * push of the landing asks the board whether it holds the approval - so the queued writes
 * have to be sent first (SRQ-RAT-161). A dry run changes nothing, and a board that does
 * not answer leaves the writes where they are: the push then refuses on its own.
 */
async function sendQueuedWrites(
  store: Store,
  repoRoot: string,
  dryRun: boolean,
): Promise<{ sent: number; problem?: string }> {
  if (dryRun) return { sent: 0 }
  if (!(store instanceof CachedRemoteStore)) return { sent: 0 }
  if (store.offlineState().pendingWrites === 0) return { sent: 0 }
  try {
    const report = await store.sync({ repoKeys: [gitCommonDir(repoRoot)] })
    return { sent: report.outcomes.filter((outcome) => outcome.state === "written").length }
  } catch (err) {
    return { sent: 0, problem: err instanceof Error ? err.message : String(err) }
  }
}

/** Delegate ledger check to an external binary when `RATTORNEY_LEDGER_BIN` is set (test harness). */
function checkLedgerViaBin(bin: string, repoRoot: string, sha: string): string[] {
  try {
    execFileSync(bin, ["commit", "check-ledger", "--sha", sha], { cwd: repoRoot, encoding: "utf8", stdio: "pipe" })
    return []
  } catch (cause) {
    const err = cause as { stderr?: string; message?: string }
    return [(err.stderr ?? err.message ?? "not in ledger").trim()]
  }
}

/** Delegate ledger entry lookup to `RATTORNEY_LEDGER_BIN`. */
function findLedgerViaBin(bin: string, repoRoot: string, sha: string): LedgerAttribution | undefined {
  try {
    const out = execFileSync(bin, ["commit", "ledger-entry", "--sha", sha], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe",
    })
    let requestId: string | undefined
    let sessionId: string | undefined
    for (const line of out.split("\n")) {
      if (line.startsWith("request ")) requestId = line.slice("request ".length).trim()
      if (line.startsWith("session ")) sessionId = line.slice("session ".length).trim()
    }
    return requestId || sessionId ? { requestId, sessionId } : undefined
  } catch {
    return undefined
  }
}

/** Delegate ledger recording to `RATTORNEY_LEDGER_BIN`. */
function recordLedgerViaBin(bin: string, repoRoot: string, sha: string, attribution: LedgerAttribution): void {
  const args = ["commit", "attest", "--sha", sha]
  if (attribution.requestId) args.push("--request", attribution.requestId)
  if (attribution.sessionId) args.push("--session", attribution.sessionId)
  execFileSync(bin, args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" })
}
