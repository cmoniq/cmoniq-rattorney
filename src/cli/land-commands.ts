import { resolve } from "node:path"
import { landBranch } from "../land/land-branch.js"
import { isFullCommitSha } from "../core/task-delivery.js"
import { recordLandedCommitsOnTasks } from "../land/land-record-delivery.js"
import { checkLedgerViaBin, findLedgerViaBin, recordLedgerViaBin } from "./land-ledger-bin.js"
import { sessionWorktreePath } from "../worktree/create-session-worktree.js"
import { approvalEntryOf } from "../land/land-approval.js"
import { isDocumentationWarningEnabled } from "../land/land-documentation.js"
import { decideLandMode } from "../land/land-mode.js"
import { collectLandOpenTasks } from "../land/land-open-tasks.js"
import { wayOutOfUnreachableRemote } from "../land/land-way-out.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import { releaseStatusReport } from "../core/release-command.js"
import { landHooksOf } from "./land-hooks.js"
import { landReportLines } from "./land-report-output.js"
import { pipelineWaitOf } from "./land-pipeline.js"
import { git } from "../hooks/git-commands.js"
import { gitRepoRoot } from "../hooks/git-checkout.js"
import { gitIsCommitApproved, gitIsTreeApproved, gitRecordApprovedCommit } from "../hooks/git-approval.js"
import { isCommitFormatEnabled, isCommitGateEnabled, runCommitMsgHook } from "../hooks/commit-msg.js"
import { readWorktreeFacts } from "../hooks/git-context.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage } from "../logging/refusal-message.js"
import type { Store } from "../store/types.js"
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
export async function runLandCommand(
  argv: readonly string[],
  storeOrFactory: Store | (() => Store),
): Promise<number> {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags, positional } = parseArgs(rest)
  if (positional.length > 0) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the landing takes no positional arguments, but got ${positional.length}.`,
        cause: positional.map((word) => `  ${word}`).join("\n"),
        wayOut: "  rattorney land [--base <branch>] [--remote <name>] [--dry-run] [--json]",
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
  const named = typeof flags["remote"] === "string" ? flags["remote"] : ""
  const remotes = remotesOf(repoRoot)
  const configuredRemote = named !== "" ? named : remotes.includes(DEFAULT_REMOTE) ? DEFAULT_REMOTE : ""
  const ledgerBin = process.env["RATTORNEY_LEDGER_BIN"]?.trim() || ""

  // A configured remote must answer (SRQ-RAT-161): `remote/base` is the single writer of
  // `base`, and repositories without any remote land on the local base branch. Probing
  // before opening the store ensures a network-isolated sandbox prints the real
  // remote-unreachable refusal instead of failing earlier on hidden ~/.local/state.
  const decision = decideLandMode({
    repoRoot,
    remote: configuredRemote,
    base,
  })
  if (decision.problems.length > 0) {
    const currentBranch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the remote ${configuredRemote} did not answer for ${base}; nothing was changed.`,
        cause: decision.problems.join("\n"),
        wayOut: wayOutOfUnreachableRemote(configuredRemote, base, currentBranch),
      }),
      CLI_REFUSED,
    )
    return 1
  }
  const remote = decision.remote
  const store = typeof storeOrFactory === "function" ? storeOrFactory() : storeOrFactory

  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
  const facts = readWorktreeFacts(repoRoot)
  const isPrimaryCheckout = facts?.isPrimaryCheckout ?? true

  const requestId = typeof flags["request"] === "string" ? flags["request"] : undefined
  const sessionId = typeof flags["session"] === "string" ? flags["session"] : undefined
  const landedRefPrefix =
    typeof flags["landed-ref-prefix"] === "string" ? flags["landed-ref-prefix"] : undefined
  const skipFfBase = flags["no-ff-base"] === true
  const isolatedNoHooks = flags["isolated-no-hooks"] === true
  const expectHead = typeof flags["expect-head"] === "string" ? flags["expect-head"].trim() : undefined

  if (isolatedNoHooks && (!expectHead || !isFullCommitSha(expectHead))) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: --isolated-no-hooks requires --expect-head <sha> with a full commit SHA.",
        cause: expectHead
          ? `Invalid --expect-head value: ${expectHead}`
          : "Missing --expect-head <sha> for isolated hookless landing.",
        wayOut: "  rattorney land --isolated-no-hooks --expect-head <full-sha>",
      }),
      CLI_REFUSED,
    )
    return 2
  }
  if (expectHead !== undefined && !isFullCommitSha(expectHead)) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: --expect-head must be a full commit SHA, got ${expectHead}.`,
        cause: "Expected a 40- or 64-character lowercase hexadecimal commit hash.",
        wayOut: "  rattorney land --expect-head <full-sha>",
      }),
      CLI_REFUSED,
    )
    return 2
  }

  // The gate of the ledger runs in every mode: the local base branch is published like the
  // remote one, so the commits it takes have to be approved there too (SRQ-RAT-162).
  const commitGateEnabled = ledgerBin !== "" ? true : isCommitGateEnabled(repoRoot)

  // The wait for the pipeline happens only when the user turned the feature on (SRQ-RAT-166).
  const pipelineWait = pipelineWaitOf(repoRoot, remote)

  // In isolated hookless mode (`SRQ-RAT-206`), repository-defined shell hooks from the checkout
  // are never loaded or executed inside the privileged worker process.
  let hooks = undefined
  if (!isolatedNoHooks) {
    const hooksOf = landHooksOf(repoRoot)
    if (hooksOf.refusal !== "") {
      reportRefusal(hooksOf.refusal, CLI_REFUSED)
      return 1
    }
    hooks = hooksOf.hooks
  }

  // The primary checkout is read before the landing, because the landing may remove the worktree.
  const primary = primaryCheckoutOf(repoRoot)

  // The release status is read before the landing, because the landing may remove the worktree
  // that holds the tools (SRQ-RAT-183). The landing names the tools and creates nothing.
  const release = releaseStatusReport(repoRoot)

  const result = await landBranch({
    repoRoot,
    ...(primary ? { primaryRoot: primary } : {}),
    worktreePath: repoRoot,
    branch,
    base,
    remote,
    dryRun: flags["dry-run"] === true,
    // Keep interactive session worktrees open on the new base SHA unless `--finish` is passed.
    keepWorktree: flags["finish"] !== true && (flags["keep-worktree"] === true ||
      isInteractiveSessionWorktree(primary, repoRoot, branch)),
    isPrimaryCheckout,
    commitFormatEnabled: ledgerBin !== "" ? false : isCommitFormatEnabled(repoRoot),
    documentationWarningEnabled: isDocumentationWarningEnabled(repoRoot),
    commitGateEnabled,
    checkCommitFormat: (sha) => problemsOfTheHeaderCheck(repoRoot, sha),
    checkLedger: (sha) => problemsOfTheLedgerCheck(store, repoRoot, sha, ledgerBin),
    pipelineWait,
    hooks,
    requestId,
    sessionId,
    landedRefPrefix,
    skipFfBase,
    isolatedNoHooks,
    ...(expectHead ? { expectHead } : {}),
    ...(json ? {} : { onLockWait: (msg: string) => process.stderr.write(`${msg}\n`) }),
    findLedgerEntry: async (sha) => {
      if (ledgerBin !== "") {
        return findLedgerViaBin(ledgerBin, repoRoot, sha)
      }
      const entry = await approvalEntryOf(store, repoRoot, sha)
      return entry ? { requestId: entry.requestId, sessionId: entry.sessionId } : undefined
    },
    recordLedger: async (sha, attribution) => {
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
  })

  if (result.ok && !result.dryRun && !result.unknown && result.landedCommits.length > 0) {
    await recordLandedCommitsOnTasks({
      store,
      gitRoot: primary ?? repoRoot,
      result,
      branch,
      worktreePath: repoRoot,
      sessionId,
    })
  }

  const openTasks =
    result.ok && !result.dryRun && !result.unknown
      ? await collectLandOpenTasks({ store, gitRoot: primary ?? repoRoot, result, sessionId, branch })
      : []

  if (json) {
    printResult(
      JSON.stringify(
        { branch, base, remote, mode: decision.mode, ...result, openTasks },
        null,
        2,
      ),
    )
    if (result.unknown) return 3
    return result.ok ? 0 : 1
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
        wayOut: `  rattorney land --base ${base}${remote === "" ? "" : ` --remote ${remote}`}`,
      }),
      CLI_REFUSED,
    )
    return 1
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
  printResult(
    landReportLines({ branch, base, result, remote, primary, openTasks, ...release }).join("\n"),
  )
  return 0
}

/** Whether `repoRoot` is an interactive session worktree (`.worktrees/<slug>` or legacy `<primary>.<slug>`). */
function isInteractiveSessionWorktree(
  primary: string | undefined,
  repoRoot: string,
  branch: string,
): boolean {
  if (primary === undefined || !branch.startsWith("session/")) return false
  const slug = branch.slice("session/".length)
  if (!slug) return false
  const current = resolve(repoRoot)
  return (
    current === resolve(sessionWorktreePath(primary, slug)) ||
    current === resolve(`${primary}.${slug}`)
  )
}

/** The problems of the commit-msg header check of a commit. */
function problemsOfTheHeaderCheck(repoRoot: string, sha: string): string[] {
  const outcome = runCommitMsgHook(repoRoot, { commitSha: sha })
  if (outcome.exitCode === 0) return []
  const text = `${outcome.stderr ?? ""}${outcome.stdout ?? ""}`.trim()
  return [text === "" ? `the commit-msg gate refused the commit (exit code ${outcome.exitCode})` : text]
}

/** The problems of the ledger check of a commit (SRQ-RAT-162). */
async function problemsOfTheLedgerCheck(
  store: Store,
  repoRoot: string,
  sha: string,
  ledgerBin: string,
): Promise<string[]> {
  if (ledgerBin !== "") return checkLedgerViaBin(ledgerBin, repoRoot, sha)
  try {
    if (await gitIsCommitApproved(store, repoRoot, sha)) return []
    if (await gitIsTreeApproved(store, repoRoot, sha)) return []
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return [`the local commit ledger could not be read: ${detail}`]
  }
  return ["the local commit ledger holds no approval for it"]
}
