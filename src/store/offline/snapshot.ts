import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { CommitLedgerEntry } from "../types.js"
import { ensureDir, readJson, removeFile } from "./files.js"

/** The databases whose documents the snapshot holds one by one. */
export type DocumentDb = "requests" | "tasks" | "incidents" | "memories"

/** Every document database backed by the snapshot cache. */
const DOCUMENT_DBS: readonly DocumentDb[] = ["requests", "tasks", "incidents", "memories"]

/** File permission mode matching the rest of the private offline cache. */
const DB_FILE_MODE = 0o600

/** A document of the snapshot together with the revision that guards the next write. */
export interface SnapshotDoc<T> {
  value: T
  rev?: string
}

interface LegacyDocumentSnapshotFile {
  pulledAt?: string
  docs?: Record<string, SnapshotDoc<unknown>>
}

interface LegacyLedgerSnapshotFile {
  pulledAt?: string
  ledger?: Record<string, CommitLedgerEntry[]>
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
  pulled_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot_ledger (
  repo_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);
`

/**
 * The snapshot of the board: what the service held the last time it answered (D1).
 *
 * The snapshot is a cache and nothing more - it may be stale, it may be wrong, and it may
 * be deleted without a loss. The revision of every document is part of it, because the
 * revision is what makes the next write safe: without it a write cannot state the
 * precondition it rests on.
 *
 * Stored in a WAL-mode SQLite database (`snapshot.db`) so point reads and point writes stay
 * O(1) instead of parsing and rewriting monolithic JSON files on every CLI invocation.
 */
export class SnapshotCache {
  private conn: DatabaseSync | undefined

  constructor(private readonly dir: string) {}

  private dbPath(): string {
    return join(this.dir, "snapshot.db")
  }

  private legacyDocFile(db: DocumentDb): string {
    return join(this.dir, `${db}.json`)
  }

  private legacyLedgerFile(): string {
    return join(this.dir, "approvals.json")
  }

  /** Whether any persisted snapshot state (SQLite or legacy JSON) already exists on disk. */
  private hasPersistedState(): boolean {
    if (existsSync(this.dbPath())) return true
    if (existsSync(this.legacyLedgerFile())) return true
    return DOCUMENT_DBS.some((db) => existsSync(this.legacyDocFile(db)))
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
    this.migrateLegacyJsonFiles(db)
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

  /** Runs `fn` inside a `BEGIN IMMEDIATE` transaction, rolling back on error. */
  private inTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      db.exec("COMMIT")
      return result
    } catch (err) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // Ignore rollback failure when transaction is already inactive.
      }
      throw err
    }
  }

  /**
   * One-time migration from legacy `<db>.json` / `approvals.json` snapshot files.
   *
   * Imports each legacy file only if `snapshot_meta` does not already hold a row for that
   * database (so concurrent processes never clobber newer SQLite data), then removes the
   * legacy JSON file to reclaim disk space.
   */
  private migrateLegacyJsonFiles(db: DatabaseSync): void {
    const hasMeta = db.prepare("SELECT 1 FROM snapshot_meta WHERE db = ?")
    const insertDoc = db.prepare(
      "INSERT OR REPLACE INTO snapshot_docs (db, id, rev, payload) VALUES (?, ?, ?, ?)",
    )
    const upsertMeta = db.prepare(
      "INSERT INTO snapshot_meta (db, pulled_at) VALUES (?, ?) ON CONFLICT(db) DO UPDATE SET pulled_at = excluded.pulled_at",
    )
    const upsertLedger = db.prepare(
      "INSERT INTO snapshot_ledger (repo_key, payload) VALUES (?, ?) ON CONFLICT(repo_key) DO UPDATE SET payload = excluded.payload",
    )

    for (const docDb of DOCUMENT_DBS) {
      const file = this.legacyDocFile(docDb)
      if (!existsSync(file)) continue
      const raw = readJson<LegacyDocumentSnapshotFile>(file)
      if (raw) {
        this.inTransaction(db, () => {
          if (hasMeta.get(docDb) !== undefined) return
          for (const [id, doc] of Object.entries(raw.docs ?? {})) {
            if (!doc || typeof doc !== "object") continue
            insertDoc.run(docDb, id, doc.rev ?? null, JSON.stringify(doc.value))
          }
          upsertMeta.run(docDb, raw.pulledAt ?? new Date(0).toISOString())
        })
      }
      removeFile(file)
    }

    const ledgerFile = this.legacyLedgerFile()
    if (existsSync(ledgerFile)) {
      const raw = readJson<LegacyLedgerSnapshotFile>(ledgerFile)
      if (raw) {
        this.inTransaction(db, () => {
          if (hasMeta.get("approvals") !== undefined) return
          for (const [repoKey, entries] of Object.entries(raw.ledger ?? {})) {
            upsertLedger.run(repoKey, JSON.stringify(entries))
          }
          upsertMeta.run("approvals", raw.pulledAt ?? new Date(0).toISOString())
        })
      }
      removeFile(ledgerFile)
    }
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
   * The board is the only authority, so the pull is the truth: a document that is not in
   * the pull does not exist any more, and the deletions come from the difference of the ids.
   */
  replaceDocs<T>(db: DocumentDb, docs: Map<string, SnapshotDoc<T>>, pulledAt: string): void {
    this.writeDocs(db, docs, pulledAt)
  }

  /**
   * Merge documents into the snapshot, keeping the revisions that are already known.
   *
   * A listing of the board does not carry the revisions (the board strips them), so the
   * merge keeps what the cache knows: a revision that was learned from a guarded read is
   * still the revision until the board says otherwise.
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
    this.inTransaction(conn, () => {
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
    this.inTransaction(conn, () => {
      clear.run(db)
      for (const [id, doc] of docs) {
        insert.run(db, id, doc.rev ?? null, JSON.stringify(doc.value))
      }
      upsertMeta.run(db, pulledAt)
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
    this.inTransaction(conn, () => {
      upsert.run(db, id, rev ?? null, JSON.stringify(value))
      ensureMeta.run(db, new Date(0).toISOString())
    })
  }

  /** Forget one document - the board no longer holds it. */
  removeDoc(db: DocumentDb, id: string): void {
    const conn = this.open(false)
    if (!conn) return
    conn.prepare("DELETE FROM snapshot_docs WHERE db = ? AND id = ?").run(db, id)
  }

  /** The ledger entries of one repository, as the last pull left them. */
  readLedger(repoKey: string): CommitLedgerEntry[] {
    const conn = this.open(false)
    if (!conn) return []
    const row = conn
      .prepare("SELECT payload FROM snapshot_ledger WHERE repo_key = ?")
      .get(repoKey) as { payload: string } | undefined
    if (!row) return []
    try {
      const parsed = JSON.parse(row.payload)
      return Array.isArray(parsed) ? (parsed as CommitLedgerEntry[]) : []
    } catch {
      return []
    }
  }

  /** Remember the ledger of one repository. */
  writeLedger(repoKey: string, entries: CommitLedgerEntry[]): void {
    const conn = this.open(true)!
    const upsert = conn.prepare(
      "INSERT INTO snapshot_ledger (repo_key, payload) VALUES (?, ?) ON CONFLICT(repo_key) DO UPDATE SET payload = excluded.payload",
    )
    const ensureMeta = conn.prepare(
      "INSERT OR IGNORE INTO snapshot_meta (db, pulled_at) VALUES ('approvals', ?)",
    )
    this.inTransaction(conn, () => {
      upsert.run(repoKey, JSON.stringify(entries))
      ensureMeta.run(new Date(0).toISOString())
    })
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
    this.inTransaction(conn, () => {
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
