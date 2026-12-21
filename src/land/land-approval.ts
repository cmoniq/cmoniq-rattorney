import { git } from "../hooks/git-commands.js"
import { gitCommonDir } from "../hooks/git-checkout.js"
import { getCommitLedgerEntry } from "../hooks/ledger.js"
import { CachedRemoteStore } from "../store/cached-remote.js"
import type { QueuedApproval, Store } from "../store/types.js"

/**
 * The approval of a commit that rattorney holds (SRQ-RAT-162).
 *
 * The ledger of the board answers first. When the board was down, rattorney queued the
 * approval itself in the outbox of its checkout - and that queued approval is one rattorney
 * holds, whether or not it has reached the board yet. The push of a landing stays closed
 * until the board holds the approval, but the landing itself accepts the commit that
 * rattorney approved.
 */

/** The tree of a commit - the content the ledger answers for. */
function treeOf(repoRoot: string, sha: string): string {
  try {
    return git(repoRoot, ["rev-parse", `${sha}^{tree}`]).trim()
  } catch {
    return ""
  }
}

/**
 * The approvals that rattorney queued itself and that the board does not hold yet.
 *
 * A store without a cache has no outbox, so it queues nothing.
 */
export function queuedApprovals(store: Store): QueuedApproval[] {
  return store instanceof CachedRemoteStore ? store.listQueuedApprovals() : []
}

/**
 * The queued approval that names a commit of this repository.
 *
 * The queued approval names the commit by its SHA or by its tree: a rebase rewrites the
 * SHA and keeps the tree, and the approval of the commit it replaces still counts.
 */
export function queuedApprovalOf(
  store: Store,
  repoRoot: string,
  sha: string,
  preloaded?: readonly QueuedApproval[],
): QueuedApproval | undefined {
  const repo = gitCommonDir(repoRoot)
  const tree = treeOf(repoRoot, sha)
  const approvals = preloaded ?? queuedApprovals(store)
  return approvals.find(
    (entry) => entry.repo === repo && (entry.sha === sha || (tree !== "" && entry.tree === tree)),
  )
}

/**
 * The request and the session an approval was given under.
 *
 * The ledger of the board holds more than this, and a queued approval may hold less - the
 * attribution of a landing needs the two names.
 */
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
  preloaded?: readonly QueuedApproval[],
): Promise<ApprovalAttribution | undefined> {
  try {
    const entry = await getCommitLedgerEntry(store, repoRoot, sha)
    if (entry) return entry
  } catch {
    // The board is unreachable and the cache holds no ledger of this repository: the
    // approval rattorney queued itself may still be the one it holds.
  }
  return queuedApprovalOf(store, repoRoot, sha, preloaded)
}
