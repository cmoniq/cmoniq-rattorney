import { RequestContractEngine } from "../core/engine.js"
import { commitDecisionOutput, commitGateOutput } from "./commit-output.js"
import { readIsolatedBranches } from "../core/isolated-branches.js"
import { RECORD_SCHEMA_VERSION } from "../core/model.js"
import { StoreUnavailableError, type ApprovalToken, type Store } from "../store/types.js"
import { git } from "./git-commands.js"
import { gitCommonDir, gitDir, gitRepoRoot, isReplayingCommits } from "./git-checkout.js"
import { gitPushRemotes, isOwnerCommit } from "./git-context.js"
import { leftoverApprovalOf, NULL_SHA } from "./git-approval.js"
import type { HookOutcome } from "./hook-outcome.js"
import { formatNoApprovalRefusal, formatPreCommitOutageRefusal } from "./offline-recovery.js"
import { formatStoreUnavailableRefusal } from "./refusal-text.js"

// The identity of a checkout and the refusal of an unreachable store are public API of this
// module; they live in modules of their own, and they are still reachable here.
export { gitCommonDir, gitDir, gitRepoRoot } from "./git-checkout.js"
export { BOARD_DOWN_PROCEDURE, formatStoreUnavailableRefusal } from "./refusal-text.js"
// The facts of the checkout and the approval of a commit are modules of their own; the
// importers of this module keep one entry point.
export {
  CHECKOUT_GUARD_FILE,
  gitConfigGet,
  gitConfigGetGlobal,
  gitPushRemotes,
  isOwnerCommit,
  readCheckoutGuardMode,
  readWorktreeFacts,
} from "./git-context.js"
export type { HookOutcome } from "./hook-outcome.js"
export {
  gitApprovedPaths,
  gitBuildApprovedTree,
  gitCommitApprove,
  gitCommitShow,
  gitIsCommitApproved,
  gitIsTreeApproved,
  gitRecordApprovedCommit,
} from "./git-approval.js"

/** The git hooks of the request contract; each answers with an exit code and a refusal. */

/**
 * `pre-commit` hook (P1 + P3 fusion, D14):
 * - Approval check fails CLOSED (no approval or unreachable store -> refuse commit).
 * - The owner's own commit is recorded without a token - the owner reviews his own work.
 *   It needs no token, so it goes through even while the store is unreachable.
 * - Cross-session scope check fails OPEN with a warning if store is unreachable.
 */
export async function runPreCommitHook(
  store: Store,
  engine: RequestContractEngine,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookOutcome> {
  const tokenKey = gitDir(cwd)
  const scopeRepo = gitRepoRoot(cwd)
  // The common directory groups the worktrees of this repository - the scope check needs it
  // to find the records of the other checkouts.
  const scopeRepoCommon = gitCommonDir(cwd)
  const warnings: string[] = []
  // The paths of the commit in flight are known before the approval is looked up: the
  // refusal of an unreachable store names them, because they are what the approval of
  // another checkout has to cover.
  const stagedPaths = git(cwd, ["diff", "--cached", "--name-only"])
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean)
  let approvalToken: ApprovalToken | undefined
  try {
    approvalToken = await store.getApprovalToken(tokenKey, false)
  } catch (err) {
    // The store is unreachable. The owner's own commit needs no token - the owner reviews
    // his own work - so the gate steps aside with a warning. An agent's commit still fails
    // closed: its approval lives in the store, and a gate that cannot read the approval
    // cannot know that the work was validated.
    if (!isOwnerCommit(cwd, env)) {
      return {
        exitCode: 1,
        stderr: await formatPreCommitOutageRefusal(store, cwd, err, env, stagedPaths),
      }
    }
    warnings.push(
      `[rattorney] WARNING: the store is unreachable - the owner's own commit goes without an approval token: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  let commitTree = ""
  try {
    commitTree = git(cwd, ["write-tree"]).trim()
  } catch {
    return {
      exitCode: 1,
      stderr:
        "\nREFUSED by request-contract-attorney (pre-commit).\n\nThe index has unmerged entries - resolve conflicts first.\n",
    }
  }

  approvalToken ??= await leftoverApprovalOf(store, tokenKey, commitTree) // the retry after commit-msg refused
  if (!approvalToken) {
    if (!isOwnerCommit(cwd, env)) {
      return {
        exitCode: 1,
        // The approval of another checkout of this repository may be the one this commit
        // needs - the refusal names it and the command that binds it here.
        stderr: await formatNoApprovalRefusal(store, cwd, env, stagedPaths),
      }
    }
    // The owner commits at the keyboard: the owner is the reviewer of his own commit.
    // The tree binding still applies - the commit has to record exactly the staged tree.
    approvalToken = {
      id: "",
      schemaVersion: RECORD_SCHEMA_VERSION,
      type: "approval-token",
      repo: tokenKey,
      tree: commitTree,
      paths: stagedPaths,
      source: "owner",
      pending: false,
      createdAt: new Date().toISOString(),
    }
  }

  if (commitTree !== approvalToken.tree) {
    if (approvalToken.paths.length > 0) {
      const approvedSet = new Set(approvalToken.paths)
      const extra = stagedPaths.filter((p) => !approvedSet.has(p))
      if (extra.length > 0) {
        return {
          exitCode: 1,
          stderr: [
            "",
            "REFUSED by request-contract-attorney (pre-commit).",
            "",
            "The commit would include paths that were not approved:",
            ...extra.map((p) => `  ${p}`),
            "",
            "Commit only the approved paths (git commit -- <paths>), or approve the rest as well.",
            "",
          ].join("\n"),
        }
      }
    }
    return {
      exitCode: 1,
      stderr: [
        "",
        "REFUSED by request-contract-attorney (pre-commit).",
        "",
        "The approved content changed after the approval.",
        `  approved tree: ${approvalToken.tree}`,
        `  commit tree:   ${commitTree}`,
        "",
        "Show the diff again and approve it again.",
        "",
      ].join("\n"),
    }
  }

  // Cross-session scope check (fails OPEN with warning per D14).
  let sessionId =
    approvalToken.sessionId || env.RATTORNEY_SESSION_ID?.trim() || env.OPENCODE_SESSION_ID?.trim() || ""
  try {
    if (!sessionId && approvalToken.requestId) {
      const rec = await store.findMessageByRequestId(approvalToken.requestId)
      if (rec) sessionId = rec.session
    }
    if (sessionId && stagedPaths.length > 0) {
      const { hard, advisory } = await engine.checkScope({
        session: sessionId,
        repo: scopeRepo,
        repoCommon: scopeRepoCommon,
        paths: stagedPaths,
        isolatedBranches: readIsolatedBranches(scopeRepo),
      })
      if (hard.length > 0) {
        return {
          exitCode: 1,
          stderr: [
            "",
            "REFUSED by request-contract-attorney (pre-commit scope gate).",
            "",
            "The commit carries the work of another open request:",
            "",
            ...hard.map((c) => `  ${c.path} - open request ${c.request} of session ${c.session}`),
            "",
          ].join("\n"),
        }
      }
      if (advisory.length > 0) {
        // Another worktree of the same repository touches the same path: the files are
        // separate, so the commit stands - the merge will have to reconcile them.
        warnings.push(
          ...advisory.map(
            (a) =>
              `[rattorney] NOTE: another worktree (${a.branch ?? "detached HEAD"}) also touched ` +
              `${a.path} - expect a merge conflict when reconciling (open request ${a.request}).`,
          ),
        )
      }
    }
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      warnings.push(`[rattorney] WARNING: scope check skipped (fail-open): ${err.message}`)
    } else {
      warnings.push(
        `[rattorney] WARNING: scope check failed (fail-open): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  // Hand approval token off to post-commit as pending (fail-closed on write error).
  try {
    await store.putApprovalToken({ ...approvalToken, repo: tokenKey, pending: true })
    await store.deleteApprovalToken(tokenKey, false)
  } catch (err) {
    // The owner's own commit needs no record in the store: the owner is the reviewer of his
    // own work. The outage is reported, not fatal - the commit cannot be published until the
    // store answers again, but it must not be lost over a record the owner never needed.
    if (isOwnerCommit(cwd, env)) {
      warnings.push(`[rattorney] WARNING: the approval could not be recorded - the owner's own commit goes through: ${err instanceof Error ? err.message : String(err)}`)
      return { exitCode: 0, stderr: warnings.join("\n") + "\n", ...commitGateOutput(approvalToken.requestId, commitTree) }
    }
    return {
      exitCode: 1,
      stderr: formatStoreUnavailableRefusal(
        "pre-commit",
        err,
        store,
        "The pending approval could not be recorded:",
      ),
    }
  }

  return { exitCode: 0, ...(warnings.length > 0 ? { stderr: warnings.join("\n") + "\n" } : {}), ...commitGateOutput(approvalToken.requestId, commitTree) }
}

/** `pre-merge-commit` hook: applies the same fail-closed approval verification before merge commits. */
export async function runPreMergeCommitHook(
  store: Store,
  engine: RequestContractEngine,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookOutcome> {
  return await runPreCommitHook(store, engine, cwd, env)
}

/**
 * `post-commit` hook: records the approved commit SHA in the worktree-shared ledger
 * and concludes the linked validated request (P1 + P3 fusion).
 */
export async function runPostCommitHook(
  store: Store,
  engine: RequestContractEngine,
  cwd: string,
): Promise<HookOutcome> {
  const tokenKey = gitDir(cwd)
  const ledgerKey = gitCommonDir(cwd)
  let pending: ApprovalToken | undefined
  try {
    pending = await store.getApprovalToken(tokenKey, true)
  } catch (err) {
    // A replayed commit never had an approval of its own: that is the landing, not a fault.
    if (isReplayingCommits(cwd)) return { exitCode: 0, note: "post-commit: a commit that a rebase replays has no approval of its own" }
    return {
      exitCode: 0,
      stderr: `[rattorney] WARNING: post-commit could not read pending approval: ${err instanceof Error ? err.message : String(err)}\n`,
    }
  }
  if (!pending) return { exitCode: 0 }

  const headTree = git(cwd, ["rev-parse", "HEAD^{tree}"]).trim()
  const headSha = git(cwd, ["rev-parse", "HEAD"]).trim()
  let conclusion: HookOutcome["conclusion"]
  let decision: { stdout?: string } = {}

  try {
    if (pending.tree === headTree) {
      await store.recordApprovedCommit({
        id: "",
        schemaVersion: RECORD_SCHEMA_VERSION,
        type: "commit-ledger",
        repo: ledgerKey,
        sha: headSha,
        tree: headTree,
        ...(pending.requestId ? { requestId: pending.requestId } : {}),
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        ...(pending.source ? { source: pending.source } : {}),
        approvedAt: new Date().toISOString(),
      })
      if (pending.requestId) {
        conclusion = {
          sha: headSha,
          requestId: pending.requestId,
          sessionId: pending.sessionId ?? "",
        }
        if (pending.sessionId) {
          const concluded = { requestId: pending.requestId, sessionId: pending.sessionId, commitSha: headSha }
          if (await engine.concludeByCommit(concluded)) decision = commitDecisionOutput(pending.requestId, headSha)
        }
      }
    }
    await store.deleteApprovalToken(tokenKey, true)
  } catch (err) {
    return {
      exitCode: 0,
      stderr: `[rattorney] WARNING: post-commit ledger update failed: ${err instanceof Error ? err.message : String(err)}\n`,
    }
  }
  return { exitCode: 0, ...(conclusion ? { conclusion } : {}), ...decision }
}

/**
 * `pre-push` hook: lists outgoing commits the remote lacks and refuses any not in the
 * repository-wide approval ledger. Fails CLOSED when the store is unreachable (D14).
 */
export async function runPrePushHook(
  store: Store,
  cwd: string,
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookOutcome> {
  const ledgerKey = gitCommonDir(cwd)
  const out: string[] = []
  const unapproved: string[] = []
  let pushedBranch = "HEAD"

  const lines = stdinText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)

  for (const line of lines) {
    const [localRef, localSha, , remoteSha] = line.split(/\s+/)
    if (!localSha || localSha === NULL_SHA) continue
    const rangeArgs =
      !remoteSha || remoteSha === NULL_SHA
        ? ["rev-list", "--reverse", localSha, "--not", "--remotes"]
        : ["rev-list", "--reverse", `${remoteSha}..${localSha}`, "--not", "--remotes"]
    const commits = git(cwd, rangeArgs)
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
    if (commits.length === 0) continue

    pushedBranch = localRef.replace(/^refs\/heads\//, "")
    out.push(`=== the push publishes ${commits.length} commit(s) on ${localRef} ===`)
    out.push("=== the repository ===")
    out.push(gitPushRemotes(cwd))
    out.push("")

    for (const sha of commits) {
      const subject = git(cwd, ["log", "-1", "--format=%s", sha]).trim()
      let ok = false
      // A rebase or a squash rewrites the SHA of a commit and keeps its content, so the
      // ledger answers for the content: the tree is what was approved.
      let approvedByContent = false
      try {
        ok = await store.isCommitApproved(ledgerKey, sha)
        if (!ok) {
          const tree = git(cwd, ["rev-parse", `${sha}^{tree}`]).trim()
          approvedByContent = await store.isTreeApproved(ledgerKey, tree)
          ok = approvedByContent
        }
      } catch (err) {
        out.push(formatStoreUnavailableRefusal("pre-push", err, store))
        return { exitCode: 1, stderr: out.join("\n") + "\n" }
      }
      if (ok) {
        const mark = approvedByContent ? " (approved by content)" : ""
        out.push(`  [approved]     ${sha.slice(0, 8)} ${subject}${mark}`)
      } else {
        out.push(`  [NOT approved] ${sha.slice(0, 8)} ${subject}`)
        unapproved.push(sha)
      }
    }
  }

  if (unapproved.length > 0) {
    if (env.RATTORNEY_PUSH_UNAPPROVED === "1" || env.SIMON_PUSH_UNAPPROVED === "1") {
      out.push("", "Push override set - publishing without the approval gate:")
      for (const sha of unapproved) out.push(`  ${sha.slice(0, 8)}`)
      out.push("")
      return { exitCode: 0, stderr: out.join("\n") + "\n" }
    }
    out.push(
      "",
      "REFUSED by request-contract-attorney (pre-push).",
      "",
      "These commits would be published without recorded approval:",
      ...unapproved.map((s) => `  ${s.slice(0, 8)}`),
      "",
      "Either approve them, or push deliberately:",
      `  RATTORNEY_PUSH_UNAPPROVED=1 git push origin ${pushedBranch}`,
      "",
    )
    return { exitCode: 1, stderr: out.join("\n") + "\n" }
  }

  return { exitCode: 0, ...(out.length > 0 ? { stderr: out.join("\n") + "\n" } : {}) }
}
