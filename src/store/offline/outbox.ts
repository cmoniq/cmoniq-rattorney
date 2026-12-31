import { readdirSync } from "node:fs"
import { join } from "node:path"
import { ensureDir, pruneEmptyDirs, readJson, removeFile, writeJsonAtomic } from "./files.js"

/** The shared work-item databases the offline outbox holds writes for. */
export type OfflineDb = "tasks" | "incidents" | "memories"

/** Every shared work-item database backed by the offline outbox, in deterministic scan order. */
const ALL_OFFLINE_DBS: readonly OfflineDb[] = ["tasks", "incidents", "memories"]

/** The state of a queued write. */
export type OutboxState = "pending" | "parked" | "applied" | "rejected"

/** What kind of write the entry carries - the replay needs it to pick the guarded write. */
export type OutboxOp = "put" | "put-if-match" | "put-memory"

/**
 * A refused write, kept until a developer decides what happens to it.
 *
 * The park is the promise of the offline mode: a write that the remote server refused is not
 * lost and not applied - it waits with both versions, so the decision can be made with the
 * facts in hand.
 */
export interface ParkedConflict {
  /** The document the write wanted to change. */
  recordId: string
  db: OfflineDb
  /** The revision the write was based on ("new" for a record that did not exist). */
  base: string
  /** The revision the remote server holds now. */
  boardRev?: string
  /** The remote server's version of the document. */
  boardValue?: unknown
  /** The version that was refused. */
  refusedValue: unknown
  /** Why the write was parked. */
  reason: string
  /** When the conflict was recorded. */
  at: string
  /** The session that ran into the conflict. */
  session: string
}

/** One queued work-item write. */
export interface OutboxEntry {
  db: OfflineDb
  recordId: string
  op: OutboxOp
  /** The remote server revision the write started from; "new" when the record does not exist yet. */
  base: string
  /** The record as it stands now. */
  latest: unknown
  /** The version that is on its way to the remote server - a change during a sync is not lost. */
  sent?: unknown
  state: OutboxState
  /** Why the entry is parked or rejected. */
  reason?: string
  /** The creation order - the replay follows it. */
  seq: number
  createdAt: string
  updatedAt: string
  /** The conflict, when the remote server refused the write. */
  conflict?: ParkedConflict
}

/**
 * The key of an entry - the database and the document it belongs to.
 *
 * The document id is encoded so ids containing slashes or colons travel cleanly on the CLI.
 */
export function outboxKey(db: OfflineDb, recordId: string): string {
  return `${db}/${encodeURIComponent(recordId)}`
}

/**
 * The durable half of the shared work-item offline cache: writes that are not on the remote server yet.
 *
 * One file per record (offline-mode.md §10.7): a record written twice while the remote server is down
 * keeps one entry with the latest content and the revision it started from, written atomically.
 */
export class Outbox {
  constructor(private readonly dir: string) {}

  private dbDir(db: OfflineDb): string {
    return join(this.dir, db)
  }

  private file(db: OfflineDb, recordId: string): string {
    return join(this.dbDir(db), `${encodeURIComponent(recordId)}.json`)
  }

  /** Every entry of the outbox (optionally filtered to `dbs`), in creation order. */
  list(options?: { dbs?: readonly OfflineDb[] }): OutboxEntry[] {
    const byKey = new Map<string, OutboxEntry>()
    const dbs = options?.dbs ?? ALL_OFFLINE_DBS
    for (const db of dbs) {
      const dir = this.dbDir(db)
      let files: string[]
      try {
        files = readdirSync(dir)
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue
        const entry = readJson<OutboxEntry>(join(dir, file))
        if (!entry) continue
        byKey.set(`${db}/${entry.recordId}`, entry)
      }
    }
    return [...byKey.values()].sort((a, b) => a.seq - b.seq)
  }

  /** One entry - the queued write of one record. */
  get(db: OfflineDb, recordId: string): OutboxEntry | undefined {
    return readJson<OutboxEntry>(this.file(db, recordId))
  }

  /** Write one entry atomically. */
  put(entry: OutboxEntry): void {
    ensureDir(this.dbDir(entry.db))
    writeJsonAtomic(this.file(entry.db, entry.recordId), entry)
  }

  /** Remove one entry - the remote server holds the record now, or the write was dropped. */
  remove(db: OfflineDb, recordId: string): void {
    removeFile(this.file(db, recordId))
    pruneEmptyDirs(this.dbDir(db), this.dir)
  }

  /** The parked conflicts of the outbox - the writes that wait for a decision. */
  parked(): OutboxEntry[] {
    return this.list().filter((entry) => entry.state === "parked")
  }

  /** The next monotonic sequence number for creation-order replay. */
  nextSeq(): number {
    ensureDir(this.dir)
    const file = join(this.dir, "seq.json")
    const current = readJson<{ next: number }>(file)?.next ?? 1
    writeJsonAtomic(file, { next: current + 1 })
    return current
  }
}
