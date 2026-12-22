import type { MessageRecord } from "../../core/model.js"
import type { ApprovalToken, CommitLedgerEntry, StoredDoc } from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import { Outbox, type OfflineDb, type OutboxEntry, type OutboxOp } from "./outbox.js"
import { SnapshotCache, type DocumentDb, type SnapshotDoc } from "./snapshot.js"
import { pruneEmptyTree, readJson, removeFile, writeJsonAtomic } from "./files.js"
import { fingerprint, type CacheLayout } from "./paths.js"

/**
 * The durable half of the offline cache: what the session reads, and what it wrote.
 *
 * The cache holds two things and nothing else (offline-mode.md D1): a snapshot of what the
 * board said - disposable, and stale by definition - and an outbox of the writes that are
 * not on the board yet - durable, and the only place a write survives an outage. The
 * approval of an offline session lives here as well: the board's live approval is never
 * written by the offline flow (§10.5).
 */
export class OfflineCache {
  constructor(
    readonly layout: CacheLayout,
    readonly snapshot: SnapshotCache,
    readonly outbox: Outbox,
  ) {}

  // --- The reads ---

  /** One document of one database, or undefined when the cache does not hold it. */
  readDoc<T>(db: OfflineDb, recordId: string): StoredDoc<T> | undefined {
    const queued = this.queued(db, recordId)
    if (queued) {
      const rev = queued.base === "new" ? undefined : queued.base
      return { value: queued.latest as T, ...(rev ? { rev } : {}) }
    }
    const cached = this.snapshot.readDoc<T>(db as DocumentDb, recordId)
    if (cached) return { value: cached.value, ...(cached.rev ? { rev: cached.rev } : {}) }
    return undefined
  }

  /** The documents of one database, with the queued writes on top. */
  readDocs<T>(db: OfflineDb, filter: (value: T) => boolean): StoredDoc<T>[] {
    const docs = new Map<string, SnapshotDoc<T>>(this.snapshot.readDocs<T>(db as DocumentDb))
    for (const entry of this.outbox.list({ dbs: [db] })) {
      if (entry.state !== "pending") continue
      const rev = entry.base === "new" ? undefined : entry.base
      docs.set(entry.recordId, { value: entry.latest as T, ...(rev ? { rev } : {}) })
    }
    const result: StoredDoc<T>[] = []
    for (const doc of docs.values()) {
      if (!filter(doc.value)) continue
      result.push({ value: doc.value, ...(doc.rev ? { rev: doc.rev } : {}) })
    }
    return result
  }

  /** The request records from the cache, with the queued writes on top. */
  readMessages(filter: (record: MessageRecord) => boolean): MessageRecord[] {
    const docs = this.snapshot.readDocs<MessageRecord>("requests")
    const merged = new Map<string, MessageRecord>()
    for (const [id, doc] of docs) merged.set(id, doc.value)
    for (const entry of this.outbox.list({ dbs: ["requests"] })) {
      if (entry.state !== "pending") continue
      merged.set(entry.recordId, entry.latest as MessageRecord)
    }
    return [...merged.values()]
      .filter(filter)
      .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  /** Overlay a pending outbox write for `recordId` on top of an online board read. */
  overlayDoc<T>(
    db: OfflineDb,
    recordId: string,
    remoteDoc: StoredDoc<T> | undefined,
  ): StoredDoc<T> | undefined {
    const queued = this.queued(db, recordId)
    if (!queued) return remoteDoc
    const rev = queued.base === "new" ? undefined : queued.base
    return { value: queued.latest as T, ...(rev ? { rev } : {}) }
  }

  /** Overlay pending outbox writes for `db` on top of an online board listing. */
  overlayDocs<T extends { id: string }>(
    db: OfflineDb,
    remoteDocs: StoredDoc<T>[],
    filter: (value: T) => boolean,
  ): StoredDoc<T>[] {
    const pending = this.outbox.list({ dbs: [db] }).filter((entry) => entry.state === "pending")
    if (pending.length === 0) return remoteDocs
    const merged = new Map<string, StoredDoc<T>>()
    for (const doc of remoteDocs) merged.set(doc.value.id, doc)
    for (const entry of pending) {
      const rev = entry.base === "new" ? undefined : entry.base
      const value = entry.latest as T
      if (filter(value)) merged.set(entry.recordId, { value, ...(rev ? { rev } : {}) })
      else merged.delete(entry.recordId)
    }
    return [...merged.values()]
  }

  /** Overlay pending request outbox writes on top of an online board message listing. */
  overlayMessages(
    remoteRecords: MessageRecord[],
    filter: (record: MessageRecord) => boolean,
  ): MessageRecord[] {
    const pending = this.outbox.list({ dbs: ["requests"] }).filter((entry) => entry.state === "pending")
    if (pending.length === 0) return remoteRecords
    const merged = new Map<string, MessageRecord>()
    for (const record of remoteRecords) merged.set(record.id, record)
    for (const entry of pending) {
      const value = entry.latest as MessageRecord
      if (filter(value)) merged.set(entry.recordId, value)
      else merged.delete(entry.recordId)
    }
    return [...merged.values()].sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  /** Drop an unsent pending outbox entry once a direct online write has superseded it on the board. */
  clearPendingIfUnsent(db: OfflineDb, recordId: string): void {
    const pending = this.queued(db, recordId)
    if (pending && pending.sent === undefined) {
      this.outbox.remove(db, recordId)
    }
  }

  /** The ledger of one repository - the board's answer, never a queued one. */
  readLedger(repo: string): CommitLedgerEntry[] {
    return this.snapshot.readLedger(repo)
  }

  // --- The writes ---

  /**
   * Queue one write in the outbox.
   *
   * One file per record (§10.7): a record that is written twice while the board is down
   * keeps one entry with the latest content, and the revision it started from.
   */
  queue(
    db: OfflineDb,
    recordId: string,
    op: OutboxOp,
    base: string,
    value: unknown,
    now: string,
  ): void {
    const existing = this.outbox.get(db, recordId)
    if (existing) {
      this.outbox.put({
        ...existing,
        op,
        latest: value,
        state: "pending",
        reason: undefined,
        conflict: undefined,
        updatedAt: now,
      })
      this.linkDependencies()
      return
    }
    this.outbox.put({
      db,
      recordId,
      op,
      base,
      latest: value,
      state: "pending",
      seq: this.outbox.nextSeq(),
      createdAt: now,
      updatedAt: now,
    })
    this.linkDependencies()
  }

  /** The queued write of one record - only a pending write hides the board's version. */
  queued(db: OfflineDb, recordId: string): OutboxEntry | undefined {
    const entry = this.outbox.get(db, recordId)
    return entry && entry.state === "pending" ? entry : undefined
  }

  /**
   * Link the ledger entry to the conclusion it belongs to (§10.5).
   *
   * The replay order is conclusion, then ledger entry: the board has to learn that the
   * work is done before it learns which commit carries it.
   */
  linkDependencies(): void {
    for (const entry of this.outbox.list()) {
      if (entry.db !== "approvals" || entry.state !== "pending") continue
      const requestId = (entry.latest as CommitLedgerEntry | undefined)?.requestId
      if (!requestId) continue
      const conclusion = this.outbox
        .list()
        .find(
          (candidate) =>
            candidate.db === "requests" &&
            candidate.state === "pending" &&
            ((candidate.latest as MessageRecord | undefined)?.requests ?? []).some(
              (request) => request.id === requestId,
            ),
        )
      if (conclusion && entry.dependsOn !== `${"requests"}/${encodeURIComponent(conclusion.recordId)}`) {
        this.outbox.put({
          ...entry,
          dependsOn: `${"requests"}/${encodeURIComponent(conclusion.recordId)}`,
          updatedAt: new Date().toISOString(),
        })
      }
    }
  }

  // --- The approval ---

  /** The file of an approval token - the offline approval lives in the cache alone. */
  private tokenFile(repo: string, pending: boolean): string {
    const dir = pending ? this.layout.pendingDir : this.layout.approvalsDir
    return `${dir}/${fingerprint(repo)}.json`
  }

  /** Keep the approval of an offline session in the cache. */
  writeToken(token: ApprovalToken): void {
    writeJsonAtomic(this.tokenFile(token.repo, token.pending === true), token)
  }

  /** The approval of an offline session, when the cache holds one. */
  readToken(repo: string, pending: boolean): ApprovalToken | undefined {
    return readJson<ApprovalToken>(this.tokenFile(repo, pending))
  }

  /** Drop the approval of an offline session and prune empty per-checkout token folders. */
  removeToken(repo: string, pending: boolean): void {
    const file = this.tokenFile(repo, pending)
    removeFile(file)
    pruneEmptyTree(this.layout.checkoutDir)
  }

  // --- The revisions ---

  /** Remember the records of a listing - the board does not deliver the revisions there. */
  rememberMessages(records: MessageRecord[]): void {
    const docs = new Map<string, SnapshotDoc<MessageRecord>>()
    for (const record of records) docs.set(record.id, { value: record })
    this.snapshot.mergeDocs("requests", docs)
  }

  /**
   * Learn the revision a write produced.
   *
   * The revision is what makes the next write safe: without it the next write cannot state
   * the precondition it rests on, and a write that cannot be guarded must not land.
   */
  async learnRevision(remote: RemoteHttpStore, db: OfflineDb, id: string): Promise<void> {
    try {
      if (db === "requests") {
        const doc = await remote.getMessage(id)
        if (doc) this.snapshot.putDoc("requests", id, doc.value, doc.rev)
        else this.snapshot.removeDoc("requests", id)
        return
      }
      if (db === "tasks") {
        const doc = await remote.getTask(id)
        if (doc) this.snapshot.putDoc("tasks", id, doc.value, doc.rev)
        return
      }
      if (db === "incidents") {
        const doc = await remote.getIncident(id)
        if (doc) this.snapshot.putDoc("incidents", id, doc.value, doc.rev)
        return
      }
      if (db === "memories") {
        const doc = await remote.getMemory(id)
        if (doc) this.snapshot.putDoc("memories", id, doc.value, doc.rev)
      }
    } catch {
      // The revision stays unknown - the next guarded write will learn it again.
    }
  }
}
