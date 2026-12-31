import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { CommitLedgerEntry } from "../types.js"
import { ensureDir, removeFile } from "./files.js"
import {
  LegacySnapshotFiles,
  clearLegacyLedgers,
  migrateLegacyJsonFiles,
  readAllLegacyLedgers,
  readLegacyLedger,
  writeLegacyLedger,
} from "./snapshot-legacy.js"
import { inTransaction } from "./sqlite-transaction.js"

/** The shared work-item databases whose documents the snapshot holds one by one. */
export type DocumentDb = "tasks" | "incidents" | "memories" | "workers"

/** Every shared work-item database backed by the snapshot cache. */
const DOCUMENT_DBS: readonly DocumentDb[] = ["tasks", "incidents", "memories", "workers"]

/** File permission mode matching the rest of the private offline cache. */
const DB_FILE_MODE = 0o600

/** A document of the snapshot together with the revision that guards the next write. */
export interface SnapshotDoc<T> {
  value: T
  rev?: string
}

/**
 * The changes of one database - the delta the change feed hands out.
 *
 * The upserts carry the revision the remote server gave them, so the next guarded write rests on
 * it without a round trip per document; the deleted ids are the tombstones of the feed.
 */
export interface SnapshotChanges<T> {
  /** The documents that changed, with the revision the remote server gave them. */
  upserts: Map<string, SnapshotDoc<T>>
  /** The ids the remote server deleted - the tombstones of the feed. */
  deleted: readonly string[]
  /** The cursor of the feed - the position the next pull starts from. */
  cursor: string
}

const CORRUPT_DB_RE = /corrupt|malformed|not a database|disk image/i

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS snapshot_docs (
  db TEXT NOT NULL,
  id TEXT NOT NULL,
  rev TEXT,
  payload TEXT NOT NULL,
  PRIMARY KEY (db, id)
);
CREATE TABLE IF NOT EXISTS snapshot_meta (
  db TEXT PRIMARY KEY,
  pulled_at TEXT NOT NULL,
  cursor TEXT
);
CREATE TABLE IF NOT EXISTS snapshot_ledger (
  repo_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);
`

  /**
   * The snapshot of the remote server: what the service held the last time it answered (D1).
   * Stored in WAL-mode SQLite (`snapshot.db`) so point reads and writes stay O(1).
   */
export class SnapshotCache {
  private conn: DatabaseSync | undefined
  private readonly legacyFiles: LegacySnapshotFiles

  constructor(private readonly dir: string) {
    this.legacyFiles = new LegacySnapshotFiles(dir)
  }

  private dbPath(): string {
    return join(this.dir, "snapshot.db")
  }

  /** Whether any persisted snapshot state (SQLite or legacy JSON) already exists on disk. */
  private hasPersistedState(): boolean {
    if (existsSync(this.dbPath())) return true
    return this.legacyFiles.anyExists(DOCUMENT_DBS)
  }

  /** Opens or initializes the SQLite snapshot database lazily, healing corrupt files. */
  private open(forWrite: boolean): DatabaseSync | undefined {
    if (this.conn) return this.conn
    if (!forWrite && !this.hasPersistedState()) return undefined

    ensureDir(this.dir)
    const path = this.dbPath()
    let db: DatabaseSync | undefined
    try {
      db = this.initDatabase(path)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!CORRUPT_DB_RE.test(message)) throw err
      this.removeDatabaseFiles(path)
      db = this.initDatabase(path)
    }

    this.conn = db
    migrateLegacyJsonFiles(db, this.legacyFiles, DOCUMENT_DBS)
    return db
  }

  private initDatabase(path: string): DatabaseSync {
    const db = new DatabaseSync(path)
    try {
      try {
        chmodSync(path, DB_FILE_MODE)
      } catch {
        // Ignore chmod failures on filesystems that do not support POSIX modes.
      }
      db.exec("PRAGMA journal_mode = WAL;")
      db.exec("PRAGMA synchronous = NORMAL;")
      db.exec("PRAGMA busy_timeout = 5000;")
      db.exec(SCHEMA_SQL)
      this.ensureMetaColumns(db)
      return db
    } catch (err) {
      try {
        db.close()
      } catch {
        // Ignore close errors during recovery.
      }
      throw err
    }
  }

  private removeDatabaseFiles(path: string): void {
    removeFile(path)
    removeFile(`${path}-wal`)
    removeFile(`${path}-shm`)
  }

  /**
   * Give a snapshot database of an older release the column of the change cursor.
   *
   * The table of the meta data was written before the change feed existed; the column is
   * added in place, so the documents the cache already holds survive the upgrade.
   */
  private ensureMetaColumns(db: DatabaseSync): void {
    const columns = db.prepare("PRAGMA table_info(snapshot_meta)").all() as Array<{ name: string }>
    if (columns.some((column) => column.name === "cursor")) return
    db.exec("ALTER TABLE snapshot_meta ADD COLUMN cursor TEXT")
  }

  /** One document of one database, or undefined when the snapshot does not hold it. */
  readDoc<T>(db: DocumentDb, id: string): SnapshotDoc<T> | undefined {
    const conn = this.open(false)
    if (!conn) return undefined
    const row = conn
      .prepare("SELECT rev, payload FROM snapshot_docs WHERE db = ? AND id = ?")
      .get(db, id) as { rev: string | null; payload: string } | undefined
    if (!row) return undefined
    try {
      const value = JSON.parse(row.payload) as T
      return row.rev ? { value, rev: row.rev } : { value }
    } catch {
      return undefined
    }
  }

  /** The documents of one database, as the last pull left them. */
  readDocs<T>(db: DocumentDb): Map<string, SnapshotDoc<T>> {
    const docs = new Map<string, SnapshotDoc<T>>()
    const conn = this.open(false)
    if (!conn) return docs
    const rows = conn
      .prepare("SELECT id, rev, payload FROM snapshot_docs WHERE db = ?")
      .all(db) as Array<{ id: string; rev: string | null; payload: string }>
    for (const row of rows) {
      try {
        const value = JSON.parse(row.payload) as T
        docs.set(row.id, row.rev ? { value, rev: row.rev } : { value })
      } catch {
        // Skip unreadable cached row; the snapshot is disposable.
      }
    }
    return docs
  }

  /**
   * Replace the documents of one database - the pull of a database.
   *
   * The remote server is the only authority, so the pull is the truth: a document that is not in
   * the pull does not exist any more, and the deletions come from the difference of the ids.
   */
  replaceDocs<T>(db: DocumentDb, docs: Map<string, SnapshotDoc<T>>, pulledAt: string): void {
    this.writeDocs(db, docs, pulledAt)
  }

  /**
   * Merge documents into the snapshot, keeping the revisions that are already known.
   *
   * A listing of the remote server does not carry the revisions (the remote server strips them), so the
   * merge keeps what the cache knows: a revision that was learned from a guarded read is
   * still the revision until the remote server says otherwise.
   */
  mergeDocs<T>(db: DocumentDb, docs: Map<string, SnapshotDoc<T>>): void {
    const conn = this.open(true)!
    const upsert = conn.prepare(`
      INSERT INTO snapshot_docs (db, id, rev, payload)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(db, id) DO UPDATE SET
        payload = excluded.payload,
        rev = COALESCE(excluded.rev, snapshot_docs.rev)
    `)
    const ensureMeta = conn.prepare(
      "INSERT OR IGNORE INTO snapshot_meta (db, pulled_at) VALUES (?, ?)",
    )
    inTransaction(conn, () => {
      for (const [id, doc] of docs) {
        upsert.run(db, id, doc.rev ?? null, JSON.stringify(doc.value))
      }
      ensureMeta.run(db, new Date(0).toISOString())
    })
  }

  /** Write the documents of one database as they are. */
  writeDocs<T>(db: DocumentDb, docs: Map<string, SnapshotDoc<T>>, pulledAt: string): void {
    const conn = this.open(true)!
    const clear = conn.prepare("DELETE FROM snapshot_docs WHERE db = ?")
    const insert = conn.prepare(
      "INSERT INTO snapshot_docs (db, id, rev, payload) VALUES (?, ?, ?, ?)",
    )
    const upsertMeta = conn.prepare(
      "INSERT INTO snapshot_meta (db, pulled_at) VALUES (?, ?) ON CONFLICT(db) DO UPDATE SET pulled_at = excluded.pulled_at",
    )
    inTransaction(conn, () => {
      clear.run(db)
      for (const [id, doc] of docs) {
        insert.run(db, id, doc.rev ?? null, JSON.stringify(doc.value))
      }
      upsertMeta.run(db, pulledAt)
    })
  }

  /**
   * Apply the changes of one database - the incremental pull.
   *
   * The upserts carry the revision of the remote server, so the next guarded write rests on it
   * without a round trip per document; the tombstones remove the documents the remote server
   * deleted - the one change a full pull can only show as a difference of the ids.
   *
   * The cursor is written together with the documents, in one transaction: a cursor ahead
   * of the data would skip a change for ever, and a cursor behind it would only repeat
   * one.
   */
  applyChanges<T>(db: DocumentDb, changes: SnapshotChanges<T>, pulledAt: string): void {
    const conn = this.open(true)!
    const upsert = conn.prepare(`
      INSERT INTO snapshot_docs (db, id, rev, payload)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(db, id) DO UPDATE SET
        payload = excluded.payload,
        rev = COALESCE(excluded.rev, snapshot_docs.rev)
    `)
    const remove = conn.prepare("DELETE FROM snapshot_docs WHERE db = ? AND id = ?")
    const upsertMeta = conn.prepare(
      "INSERT INTO snapshot_meta (db, pulled_at, cursor) VALUES (?, ?, ?) ON CONFLICT(db) DO UPDATE SET pulled_at = excluded.pulled_at, cursor = excluded.cursor",
    )
    inTransaction(conn, () => {
      for (const [id, doc] of changes.upserts) {
        upsert.run(db, id, doc.rev ?? null, JSON.stringify(doc.value))
      }
      for (const id of changes.deleted) {
        remove.run(db, id)
      }
      upsertMeta.run(db, pulledAt, changes.cursor)
    })
  }

  /** Remember one document - a read that learned a revision, or a write that landed. */
  putDoc<T>(db: DocumentDb, id: string, value: T, rev?: string): void {
    const conn = this.open(true)!
    const upsert = conn.prepare(
      "INSERT OR REPLACE INTO snapshot_docs (db, id, rev, payload) VALUES (?, ?, ?, ?)",
    )
    const ensureMeta = conn.prepare(
      "INSERT OR IGNORE INTO snapshot_meta (db, pulled_at) VALUES (?, ?)",
    )
    inTransaction(conn, () => {
      upsert.run(db, id, rev ?? null, JSON.stringify(value))
      ensureMeta.run(db, new Date(0).toISOString())
    })
  }

  /** Forget one document - the remote server no longer holds it. */
  removeDoc(db: DocumentDb, id: string): void {
    const conn = this.open(false)
    if (!conn) return
    conn.prepare("DELETE FROM snapshot_docs WHERE db = ? AND id = ?").run(db, id)
  }

  /** All legacy ledger rows still stored in `snapshot_ledger` (for one-time migration into local SQLite). */
  readAllLegacyLedgers(): Map<string, CommitLedgerEntry[]> {
    const conn = this.open(false)
    if (!conn) return new Map()
    return readAllLegacyLedgers(conn)
  }

  /** Clear migrated legacy ledger rows so future startups skip migration in O(1). */
  clearLegacyLedgers(): void {
    const conn = this.open(false)
    if (!conn) return
    clearLegacyLedgers(conn)
  }

  /** Read a single legacy ledger row from `snapshot_ledger` (if still present prior to migration). */
  readLedger(repoKey: string): CommitLedgerEntry[] {
    const conn = this.open(false)
    if (!conn) return []
    return readLegacyLedger(conn, repoKey)
  }

  /** Store a legacy ledger row (used by migration tests). */
  writeLedger(repoKey: string, entries: CommitLedgerEntry[]): void {
    const conn = this.open(true)!
    writeLegacyLedger(conn, repoKey, entries)
  }

  /** When the snapshot was pulled. */
  pulledAt(db: DocumentDb | "approvals"): string | undefined {
    const conn = this.open(false)
    if (!conn) return undefined
    const row = conn
      .prepare("SELECT pulled_at FROM snapshot_meta WHERE db = ?")
      .get(db) as { pulled_at: string } | undefined
    return row?.pulled_at
  }

  /**
   * The cursor of the change feed of one database.
   *
   * The cursor is the position of the remote server the snapshot stands at: the next pull asks for
   * the changes since it. A database without a cursor is one the snapshot never pulled
   * from the feed - it needs the full pull.
   */
  cursor(db: DocumentDb): string | undefined {
    const conn = this.open(false)
    if (!conn) return undefined
    const row = conn
      .prepare("SELECT cursor FROM snapshot_meta WHERE db = ?")
      .get(db) as { cursor: string | null } | undefined
    return row?.cursor ?? undefined
  }

  /** The age of the snapshot in seconds - the age a cached read carries. */
  ageSeconds(db: DocumentDb | "approvals", now: Date = new Date()): number | undefined {
    const pulledAt = this.pulledAt(db)
    if (!pulledAt) return undefined
    const at = Date.parse(pulledAt)
    if (Number.isNaN(at)) return undefined
    return Math.max(0, Math.round((now.getTime() - at) / 1000))
  }

  /** Forget a database of the snapshot - the pull replaces it anyway. */
  clearDocs(db: DocumentDb): void {
    const conn = this.open(false)
    if (!conn) return
    inTransaction(conn, () => {
      conn.prepare("DELETE FROM snapshot_docs WHERE db = ?").run(db)
      conn.prepare("DELETE FROM snapshot_meta WHERE db = ?").run(db)
    })
  }

  /** Close the underlying SQLite connection, if open. */
  close(): void {
    if (!this.conn) return
    try {
      this.conn.close()
    } finally {
      this.conn = undefined
    }
  }
}
