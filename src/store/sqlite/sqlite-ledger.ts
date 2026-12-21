import { ledgerKey, tokenKey } from "../document-keys.js"
import type { ApprovalToken, CommitLedgerEntry } from "../types.js"
import type { DocumentTable } from "./document-table.js"
import { KIND_LEDGER, KIND_TOKEN } from "./schema.js"
import { ledgerColumns } from "./index-columns.js"
import { listRecords, readRecord, writeRecord } from "./records.js"

/**
 * The ledger of the SQLite store.
 *
 * The ledger holds two kinds of record: the approval token of the commit that is in
 * progress, and the entry of a commit that was approved. The queries over them answer
 * the questions of the commit gate - is this commit approved, does the ledger hold this
 * content - and one of them answers across repositories, because content that was
 * approved once has passed the gates wherever it goes.
 */
export class SqliteLedger {
  constructor(private readonly table: DocumentTable) {}

  /** Bind the approval of the commit that is about to be made. */
  async putApprovalToken(token: ApprovalToken): Promise<void> {
    const id = tokenKey(token.repo, Boolean(token.pending))
    writeRecord(this.table, KIND_TOKEN, id, token, {})
  }

  /** The approval that waits for a commit, if there is one. */
  async getApprovalToken(repo: string, pending = false): Promise<ApprovalToken | undefined> {
    const found = readRecord<ApprovalToken>(this.table, KIND_TOKEN, tokenKey(repo, pending))
    return found?.value
  }

  /** Drop an approval that was not used. */
  async deleteApprovalToken(repo: string, pending = false): Promise<void> {
    this.table.delete(KIND_TOKEN, tokenKey(repo, pending))
  }

  /** Write the entry of a commit that was approved. */
  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    const id = ledgerKey(entry.repo, entry.sha)
    writeRecord(this.table, KIND_LEDGER, id, entry, ledgerColumns(entry))
  }

  /** Whether the ledger holds the commit itself. */
  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    return readRecord(this.table, KIND_LEDGER, ledgerKey(repo, sha)) !== undefined
  }

  /** Whether the ledger holds the tree - the content - of an approved commit of a repository. */
  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    const found = listRecords(this.table, KIND_LEDGER, "repo = ? AND tree = ?", [repo, tree], "approved_at ASC", 1)
    return found.length > 0
  }

  /**
   * Whether the ledger holds the tree - the content - of an approved commit of any repository.
   *
   * The lookup is not scoped to a repository on purpose: content that was approved once has
   * passed the gates, and a repository that takes that content over does not change it.
   */
  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    const found = listRecords(this.table, KIND_LEDGER, "tree = ?", [tree], "approved_at ASC", 1)
    return found.length > 0
  }

  /** The entries the ledger holds for a repository, the oldest first. */
  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    return listRecords<CommitLedgerEntry>(this.table, KIND_LEDGER, "repo = ?", [repo], "approved_at ASC").map(
      (entry) => entry.value,
    )
  }
}
