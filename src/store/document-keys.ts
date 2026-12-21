import { createHash } from "node:crypto"

/**
 * The keys of the approval tokens and the commit ledger.
 *
 * Every store keys them the same way: a token of a repository is `token:<hash>` (the
 * pending one `pending:<hash>`), and an approved commit is `commit:<hash>:<sha>`. The
 * hash keeps the path of the repository out of the key, so the key does not leak where
 * the repository lives.
 */

/** A stable short hash of a repository path - the key of the approval tokens. */
function repoHash(repo: string): string {
  return createHash("sha256").update(repo).digest("hex").slice(0, 16)
}

/** The key of the approval token of a repository - the pending token has a key of its own. */
export function tokenKey(repo: string, pending = false): string {
  return `${pending ? "pending" : "token"}:${repoHash(repo)}`
}

/** The key of the ledger entry of one approved commit. */
export function ledgerKey(repo: string, sha: string): string {
  return `commit:${repoHash(repo)}:${sha}`
}
