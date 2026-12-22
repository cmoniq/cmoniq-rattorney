import { getCommitLedgerEntry } from "../hooks/ledger.js"
import type { Store } from "../store/types.js"

/**
 * The approval attribution of a commit in the local ledger (SRQ-RAT-162).
 *
 * The commit ledger lives in the local SQLite store on this workstation, so landing reads
 * original request and session attribution directly without consulting any remote outbox.
 */

/** The request and the session an approval was given under. */
export interface ApprovalAttribution {
  readonly requestId?: string
  readonly sessionId?: string
}

/**
 * The entry of the approval of a commit - the request and the session it was approved under.
 *
 * The entry of a commit is found by its SHA: the entry of another commit with the same
 * tree belongs to that commit and not to this one.
 */
export async function approvalEntryOf(
  store: Store,
  repoRoot: string,
  sha: string,
): Promise<ApprovalAttribution | undefined> {
  try {
    return await getCommitLedgerEntry(store, repoRoot, sha)
  } catch {
    return undefined
  }
}
