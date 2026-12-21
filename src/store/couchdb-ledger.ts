/**
 * The ledger of the CouchDB store.
 *
 * The ledger holds two kinds of record: the approval token of the commit that is in
 * progress, and the entry of a commit that was approved. The queries over them answer the
 * questions of the commit gate - is this commit approved, does the ledger hold this
 * content - and one of them answers across repositories, because content that was
 * approved once has passed the gates wherever it goes.
 *
 * The class lives in its own module because `couchdb.ts` is over the size budget and may
 * only shrink. The storage it needs is what the concrete store provides.
 */

import { ledgerKey, tokenKey } from "./document-keys.js"
import { stripCouchMeta, type CouchDoc } from "./couchdb-document.js"
import type { ApprovalToken, CommitLedgerEntry } from "./types.js"

/**
 * The ledger of the CouchDB store: the tokens of the commits in progress and the entries
 * of the commits that were approved.
 *
 * The class is abstract - it needs the storage of a concrete store, and the concrete store
 * is what knows how a document is written.
 */
export abstract class CouchLedger {
  /** The database the approvals and the ledger entries live in. */
  protected abstract readonly approvalsDb: string

  /** The documents that match a selector. */
  protected abstract findDocs<T extends object>(
    db: string,
    selector: Record<string, unknown>,
    limit?: number,
  ): Promise<T[]>

  /** One document by its id. */
  protected abstract getDoc(db: string, id: string): Promise<CouchDoc | undefined>

  /** Write a document, replacing an older revision of the same id. */
  protected abstract upsert(db: string, id: string, payload: Record<string, unknown>): Promise<void>

  /** Remove a document. */
  protected abstract deleteDoc(db: string, id: string): Promise<void>

  /** Bind the approval of the commit that is about to be made. */
  async putApprovalToken(token: ApprovalToken): Promise<void> {
    const id = tokenKey(token.repo, Boolean(token.pending))
    await this.upsert(this.approvalsDb, id, { ...token, id })
  }

  /** The approval that waits for a commit, if there is one. */
  async getApprovalToken(repo: string, pending = false): Promise<ApprovalToken | undefined> {
    const doc = await this.getDoc(this.approvalsDb, tokenKey(repo, pending))
    return doc ? stripCouchMeta<ApprovalToken>(doc) : undefined
  }

  /** Drop an approval that was not used. */
  async deleteApprovalToken(repo: string, pending = false): Promise<void> {
    await this.deleteDoc(this.approvalsDb, tokenKey(repo, pending))
  }

  /** Write the entry of a commit that was approved. */
  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    const id = ledgerKey(entry.repo, entry.sha)
    await this.upsert(this.approvalsDb, id, { ...entry, id })
  }

  /** Whether the ledger holds the commit itself. */
  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    const doc = await this.getDoc(this.approvalsDb, ledgerKey(repo, sha))
    return doc !== undefined
  }

  /** Whether the ledger holds the tree - the content - of an approved commit of a repository. */
  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    const docs = await this.findDocs<CommitLedgerEntry>(
      this.approvalsDb,
      { type: "commit-ledger", repo, tree },
      1,
    )
    return docs.length > 0
  }

  /**
   * Whether the ledger holds the tree - the content - of an approved commit of any repository.
   *
   * The lookup is not scoped to a repository on purpose: content that was approved once has
   * passed the gates, and a repository that takes that content over does not change it. A
   * transfer from one repository into another is such a case.
   */
  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    const docs = await this.findDocs<CommitLedgerEntry>(
      this.approvalsDb,
      { type: "commit-ledger", tree },
      1,
    )
    return docs.length > 0
  }

  /** The entries the ledger holds for a repository, the oldest first. */
  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    const docs = await this.findDocs<CommitLedgerEntry>(this.approvalsDb, {
      type: "commit-ledger",
      repo,
    })
    return docs.sort((a, b) => (a.approvedAt < b.approvedAt ? -1 : a.approvedAt > b.approvedAt ? 1 : 0))
  }
}
