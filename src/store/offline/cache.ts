import type { StoredDoc } from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import { Outbox, type OfflineDb, type OutboxEntry, type OutboxOp } from "./outbox.js"
import { SnapshotCache, type DocumentDb, type SnapshotDoc } from "./snapshot.js"
import type { CacheLayout } from "./paths.js"

/**
 * The durable half of the shared work-item offline cache: what the workstation reads and writes
 * for `tasks`, `incidents`, and `memories` while the remote server is unreachable (offline-mode.md D1).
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

  /** Drop an unsent pending outbox entry once a direct online write has superseded it on the remote server. */
  clearPendingIfUnsent(db: OfflineDb, recordId: string): void {
    const pending = this.queued(db, recordId)
    if (pending && pending.sent === undefined) {
      this.outbox.remove(db, recordId)
    }
  }

  // --- The writes ---

  /**
   * Queue one work-item write in the outbox.
   *
   * One file per record (§10.7): a record written twice while the remote server is down keeps one
   * entry with the latest content and the revision it started from.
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
  }

  /** The queued write of one record - only a pending write hides the remote server's version. */
  queued(db: OfflineDb, recordId: string): OutboxEntry | undefined {
    const entry = this.outbox.get(db, recordId)
    return entry && entry.state === "pending" ? entry : undefined
  }

  // --- The revisions ---

  /** Learn the revision a write produced so the next guarded write can state its precondition. */
  async learnRevision(remote: RemoteHttpStore, db: OfflineDb, id: string): Promise<void> {
    try {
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
