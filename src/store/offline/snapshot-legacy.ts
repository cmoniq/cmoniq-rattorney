import { existsSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { CommitLedgerEntry } from "../types.js"
import { readJson, removeFile } from "./files.js"
import { inTransaction } from "./sqlite-transaction.js"

/**
 * The legacy state of the snapshot - the JSON files of the releases before the SQLite
 * database, and the ledger rows that were migrated into the local database of the
 * workstation.
 *
 * The concern lives in a module of its own: it happens once, it is about the past, and the
 * snapshot itself is about the present.
 */

/** A document of the legacy snapshot file. */
interface LegacyDocumentSnapshotFile {
  pulledAt?: string
  docs?: Record<string, { value?: unknown; rev?: string }>
}

/** The legacy file of the approvals and the ledger. */
interface LegacyLedgerSnapshotFile {
  pulledAt?: string
  ledger?: Record<string, CommitLedgerEntry[]>
}

/** The legacy files of one snapshot directory. */
export class LegacySnapshotFiles {
  constructor(private readonly dir: string) {}

  /** The legacy file of the documents of one database. */
  docFile(db: string): string {
    return join(this.dir, `${db}.json`)
  }

  /** The legacy file of the approvals and the ledger. */
  ledgerFile(): string {
    return join(this.dir, "approvals.json")
  }

  /** Whether any legacy file is still on disk. */
  anyExists(dbs: readonly string[]): boolean {
    if (existsSync(this.ledgerFile())) return true
    return dbs.some((db) => existsSync(this.docFile(db)))
  }
}

/**
 * One-time migration from the legacy `<db>.json` / `approvals.json` snapshot files.
 *
 * The documents move into the SQLite database and the legacy files are removed, so the
 * migration never runs twice.
 */
export function migrateLegacyJsonFiles(
  db: DatabaseSync,
  files: LegacySnapshotFiles,
  dbs: readonly string[],
): void {
  const hasMeta = db.prepare("SELECT 1 FROM snapshot_meta WHERE db = ?")
  const insertDoc = db.prepare("INSERT OR REPLACE INTO snapshot_docs (db, id, rev, payload) VALUES (?, ?, ?, ?)")
  const upsertMeta = db.prepare("INSERT INTO snapshot_meta (db, pulled_at) VALUES (?, ?) ON CONFLICT(db) DO UPDATE SET pulled_at = excluded.pulled_at")
  const upsertLedger = db.prepare("INSERT INTO snapshot_ledger (repo_key, payload) VALUES (?, ?) ON CONFLICT(repo_key) DO UPDATE SET payload = excluded.payload")
  for (const docDb of dbs) {
    const file = files.docFile(docDb)
    if (!existsSync(file)) continue
    const raw = readJson<LegacyDocumentSnapshotFile>(file)
    if (raw) {
      inTransaction(db, () => {
        if (hasMeta.get(docDb) !== undefined) return
        for (const [id, doc] of Object.entries(raw.docs ?? {})) {
          if (doc && typeof doc === "object") insertDoc.run(docDb, id, doc.rev ?? null, JSON.stringify(doc.value))
        }
        upsertMeta.run(docDb, raw.pulledAt ?? new Date(0).toISOString())
      })
    }
    removeFile(file)
  }
  const ledgerFile = files.ledgerFile()
  if (existsSync(ledgerFile)) {
    const raw = readJson<LegacyLedgerSnapshotFile>(ledgerFile)
    if (raw) {
      inTransaction(db, () => {
        if (hasMeta.get("approvals") !== undefined) return
        for (const [repoKey, entries] of Object.entries(raw.ledger ?? {})) upsertLedger.run(repoKey, JSON.stringify(entries))
        upsertMeta.run("approvals", raw.pulledAt ?? new Date(0).toISOString())
      })
    }
    removeFile(ledgerFile)
  }
}

/** All legacy ledger rows still stored in `snapshot_ledger` (for one-time migration into local SQLite). */
export function readAllLegacyLedgers(db: DatabaseSync): Map<string, CommitLedgerEntry[]> {
  const result = new Map<string, CommitLedgerEntry[]>()
  const rows = db
    .prepare("SELECT repo_key, payload FROM snapshot_ledger")
    .all() as Array<{ repo_key: string; payload: string }>
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload)
      if (Array.isArray(parsed)) result.set(row.repo_key, parsed as CommitLedgerEntry[])
    } catch {
      // Ignore corrupt cached rows.
    }
  }
  return result
}

/** Clear migrated legacy ledger rows so future startups skip migration in O(1). */
export function clearLegacyLedgers(db: DatabaseSync): void {
  inTransaction(db, () => {
    db.prepare("DELETE FROM snapshot_ledger").run()
    db.prepare("DELETE FROM snapshot_meta WHERE db = 'approvals'").run()
  })
}

/** Read a single legacy ledger row from `snapshot_ledger` (if still present prior to migration). */
export function readLegacyLedger(db: DatabaseSync, repoKey: string): CommitLedgerEntry[] {
  return readAllLegacyLedgers(db).get(repoKey) ?? []
}

/** Store a legacy ledger row (used by migration tests). */
export function writeLegacyLedger(db: DatabaseSync, repoKey: string, entries: CommitLedgerEntry[]): void {
  inTransaction(db, () => {
    db
      .prepare("INSERT INTO snapshot_ledger (repo_key, payload) VALUES (?, ?) ON CONFLICT(repo_key) DO UPDATE SET payload = excluded.payload")
      .run(repoKey, JSON.stringify(entries))
    db.prepare("INSERT OR IGNORE INTO snapshot_meta (db, pulled_at) VALUES ('approvals', ?)").run(new Date(0).toISOString())
  })
}
