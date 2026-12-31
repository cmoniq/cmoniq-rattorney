import { RequestContractEngine } from "../core/engine.js"
import { readIsolatedBranches } from "../core/isolated-branches.js"
import { RECORD_SCHEMA_VERSION } from "../core/model.js"
import { StoreUnavailableError, type ApprovalToken, type Store } from "../store/types.js"
import { commitGateOutput } from "./commit-output.js"
import { leftoverApprovalOf } from "./git-approval.js"
import { gitCommonDir, gitDir, gitRepoRoot } from "./git-checkout.js"
import { git } from "./git-commands.js"
import { isOwnerCommit } from "./git-context.js"
import type { HookOutcome } from "./hook-outcome.js"
import { formatNoApprovalRefusal, formatPreCommitOutageRefusal } from "./offline-recovery.js"
import { formatStoreUnavailableRefusal } from "./refusal-text.js"
import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"

/** Maximum number of changed paths shown on an `approved_content_changed` refusal. */
const MAX_CHANGED_TREE_PATHS = 20

/** Best-effort `git diff-tree` listing between the approved tree and staged tree. */
function diffTreePaths(cwd: string, approvedTree: string, commitTree: string): string[] {
  try {
    const out = git(cwd, ["diff-tree", "--no-commit-id", "--name-status", "-r", approvedTree, commitTree])
    const lines = out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length <= MAX_CHANGED_TREE_PATHS) return lines
    return [...lines.slice(0, MAX_CHANGED_TREE_PATHS), `... (${lines.length - MAX_CHANGED_TREE_PATHS} more)`]
  } catch {
    return []
  }
}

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
    const changedPaths = diffTreePaths(cwd, approvalToken.tree, commitTree)
    return {
      exitCode: 1,
      stderr: [
        "",
        "REFUSED by request-contract-attorney (pre-commit).",
        "",
        "The approved content changed after the approval.",
        `  approved tree: ${approvalToken.tree}`,
        `  commit tree:   ${commitTree}`,
        ...(changedPaths.length > 0
          ? ["", "Changed paths between approved tree and staged tree:", ...changedPaths.map((line) => `  ${line}`)]
          : []),
        "",
        "Show the diff again and approve it again.",
        "",
      ].join("\n"),
    }
  }

  // Cross-session scope check (fails OPEN with warning per D14).
  let sessionId = approvalToken.sessionId || agentSessionOf(env)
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
            "Take these files out of this commit and leave them to that session:",
            `  git restore --staged -- ${hard.map((c) => JSON.stringify(c.path)).join(" ")}`,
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
      warnings.push(
        `[rattorney] WARNING: the approval could not be recorded - the owner's own commit goes through: ${err instanceof Error ? err.message : String(err)}`,
      )
      return {
        exitCode: 0,
        stderr: warnings.join("\n") + "\n",
        ...commitGateOutput(approvalToken.requestId, commitTree),
      }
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

  return {
    exitCode: 0,
    ...(warnings.length > 0 ? { stderr: warnings.join("\n") + "\n" } : {}),
    ...commitGateOutput(approvalToken.requestId, commitTree),
  }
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
