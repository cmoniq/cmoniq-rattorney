import { createHash } from "node:crypto"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { INDEX_COLUMNS, type IndexColumn } from "./schema.js"

/** The values of the index columns of one document. */
export type ColumnValues = Partial<Record<IndexColumn, string | null>>

/** One row of the documents table. */
export interface DocumentRow {
  kind: string
  id: string
  rev: number
  payload: string
  session: string | null
  stamp: string | null
  state: string | null
  repo: string | null
  repo_common: string | null
  request_ids: string | null
  has_open_requests: string | null
  project: string | null
  chain: string | null
  status: string | null
  created_at: string | null
  date: string | null
  tags: string | null
  supersedes: string | null
  sha: string | null
  tree: string | null
  approved_at: string | null
}

const INSERT_SQL = `INSERT INTO documents (kind, id, rev, payload, ${INDEX_COLUMNS.join(", ")})
VALUES (?, ?, ?, ?, ${INDEX_COLUMNS.map(() => "?").join(", ")})
ON CONFLICT(kind, id) DO UPDATE SET
  rev = excluded.rev,
  payload = excluded.payload,
  ${INDEX_COLUMNS.map((name) => `${name} = excluded.${name}`).join(",\n  ")}`

/**
 * The one table of the store, seen from the outside.
 *
 * Every kind of document goes through the same three paths - write, read, list - so the
 * SQL lives here once and the store above it only decides what a document means.
 */
export class DocumentTable {
  private readonly db: DatabaseSync
  private readonly insert: StatementSync
  private readonly selectById: StatementSync
  private readonly deleteById: StatementSync
  private readonly selectIdsByKind: StatementSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.insert = db.prepare(INSERT_SQL)
    this.selectById = db.prepare("SELECT * FROM documents WHERE kind = ? AND id = ?")
    this.deleteById = db.prepare("DELETE FROM documents WHERE kind = ? AND id = ?")
    this.selectIdsByKind = db.prepare("SELECT id FROM documents WHERE kind = ?")
  }

  /** Write the document, replacing the row of the same id. */
  upsert(kind: string, id: string, rev: number, payload: string, columns: ColumnValues): void {
    const values = INDEX_COLUMNS.map((name) => columns[name] ?? null)
    this.insert.run(kind, id, rev, payload, ...values)
  }

  /** The row of the document, when it exists. */
  fetch(kind: string, id: string): DocumentRow | undefined {
    return this.selectById.get(kind, id) as DocumentRow | undefined
  }

  /** Remove the row of the document. */
  delete(kind: string, id: string): void {
    this.deleteById.run(kind, id)
  }

  /** All document ids of a kind without deserializing payloads. */
  listIds(kind: string): string[] {
    return (this.selectIdsByKind.all(kind) as Array<{ id: string }>).map((row) => row.id)
  }

  /** The rows of the kind that match the filter, in the given order. */
  query(
    kind: string,
    where: string,
    params: (string | number | null)[],
    orderBy: string,
    limit?: number,
  ): DocumentRow[] {
    const sql = `SELECT * FROM documents WHERE kind = ? AND (${where}) ORDER BY ${orderBy}${
      limit === undefined ? "" : ` LIMIT ${limit}`
    }`
    return this.db.prepare(sql).all(kind, ...params) as unknown as DocumentRow[]
  }

  /**
   * Run the body inside a write transaction that takes the write lock at once.
   *
   * The lock is what makes a guarded write atomic: two worktrees that share the database
   * read the revision and write it under the same lock, so the second one finds the
   * revision the first one changed and refuses its write.
   */
  transaction<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = body()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }
}

/**
 * The revision of a document, as the string the store hands out.
 *
 * The shape mirrors a CouchDB `_rev` (a counter and a hash of the id) so every store
 * answers the same kind of revision and a guarded write compares like with like.
 */
export function revisionOf(id: string, counter: number): string {
  return `${counter}-${createHash("sha256").update(id).digest("hex").slice(0, 32)}`
}
