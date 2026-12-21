import { execFileSync } from "node:child_process"
import { gitEnvironment } from "../core/git-environment.js"
import type { CommitLedgerEntry, Store } from "../store/types.js"
import { gitCommonDir } from "./git.js"

/**
 * The ledger of a repository, read by the commit.
 *
 * The ledger is content-addressed: an entry names a commit by its SHA and by its tree, so a
 * rewritten commit is found by the content it kept. The entry of a commit itself is found by
 * its SHA - the entry of another commit with the same tree belongs to that commit, not to
 * this one.
 */

/** Resolve a revision to the SHA of the commit it names. */
function resolveCommit(cwd: string, revision: string): string {
  return execFileSync("git", ["rev-parse", revision], {
    cwd,
    encoding: "utf8",
    env: gitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

/**
 * The ledger entry of a commit: the request and the session it was approved under.
 *
 * The landing needs it to carry the attribution of a commit it rewrites over to the
 * rewritten commit, so the entry of the commit it replaces is the one that is looked up.
 * A commit the ledger does not hold has no entry, and the answer is `undefined`.
 */
export async function getCommitLedgerEntry(
  store: Store,
  cwd: string,
  sha?: string,
): Promise<CommitLedgerEntry | undefined> {
  const resolved = resolveCommit(cwd, sha?.trim() || "HEAD")
  const entries = await store.listApprovedCommits(gitCommonDir(cwd))
  return entries.find((entry) => entry.sha === resolved)
}
