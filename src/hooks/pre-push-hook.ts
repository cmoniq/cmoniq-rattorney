import type { Store } from "../store/types.js"
import { NULL_SHA } from "./git-approval.js"
import { gitCommonDir } from "./git-checkout.js"
import { git } from "./git-commands.js"
import { gitPushRemotes } from "./git-context.js"
import type { HookOutcome } from "./hook-outcome.js"
import { formatStoreUnavailableRefusal } from "./refusal-text.js"

function hasLocalCommit(cwd: string, sha: string): boolean {
  try {
    git(cwd, ["cat-file", "-e", `${sha}^{commit}`])
    return true
  } catch {
    return false
  }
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
    // A concurrent push from another checkout can advertise a remoteSha that this checkout has
    // not fetched yet; fall back to `--not --remotes` so `rev-list` stays fail-closed instead of
    // crashing with `Invalid revision range`.
    const hasRemoteBase = Boolean(remoteSha) && remoteSha !== NULL_SHA && hasLocalCommit(cwd, remoteSha)
    const rangeArgs = hasRemoteBase
      ? ["rev-list", "--reverse", `${remoteSha}..${localSha}`, "--not", "--remotes"]
      : ["rev-list", "--reverse", localSha, "--not", "--remotes"]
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

  return { exitCode: 0, ...(out.length > 0 ? { note: out.join("\n") + "\n" } : {}) }
}
