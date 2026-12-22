import { RequestContractEngine } from "../core/engine.js"
import { RECORD_SCHEMA_VERSION } from "../core/model.js"
import type { ApprovalToken, Store } from "../store/types.js"
import { commitDecisionOutput } from "./commit-output.js"
import { gitCommonDir, gitDir, isReplayingCommits } from "./git-checkout.js"
import { git } from "./git-commands.js"
import type { HookOutcome } from "./hook-outcome.js"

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
    if (isReplayingCommits(cwd)) {
      return { exitCode: 0, note: "post-commit: a commit that a rebase replays has no approval of its own" }
    }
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
