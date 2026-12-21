import { ConflictError } from "../types.js"
import { DocumentTable, revisionOf, type ColumnValues } from "./document-table.js"

/** A stored document together with the revision that guards the next write. */
export interface StoredRecord<T> {
  value: T
  rev: string
}

/** The document of the kind, when it exists. */
export function readRecord<T>(table: DocumentTable, kind: string, id: string): StoredRecord<T> | undefined {
  const row = table.fetch(kind, id)
  if (!row) return undefined
  return { value: JSON.parse(row.payload) as T, rev: revisionOf(id, row.rev) }
}

/** Write the document and hand out its new revision. */
export function writeRecord<T>(
  table: DocumentTable,
  kind: string,
  id: string,
  value: T,
  columns: ColumnValues,
): StoredRecord<T> {
  return table.transaction(() => {
    const rev = nextRevision(table, kind, id)
    const payload = JSON.stringify(value)
    table.upsert(kind, id, rev, payload, columns)
    return { value: JSON.parse(payload) as T, rev: revisionOf(id, rev) }
  })
}

/**
 * Write the document only when it does not exist yet.
 *
 * The check and the write share one transaction, so two writers that create the same
 * document cannot both land: the second one finds the document and gets a `ConflictError`.
 */
export function writeNewRecord<T>(
  table: DocumentTable,
  kind: string,
  id: string,
  value: T,
  columns: ColumnValues,
  existsMessage: string,
): StoredRecord<T> {
  return table.transaction(() => {
    if (table.fetch(kind, id)) throw new ConflictError(id, existsMessage)
    const rev = 1
    const payload = JSON.stringify(value)
    table.upsert(kind, id, rev, payload, columns)
    return { value: JSON.parse(payload) as T, rev: revisionOf(id, rev) }
  })
}

/**
 * Write the document only when the stored revision still equals the expected one.
 *
 * `expectedRev === undefined` means the document must not exist yet. The check and the
 * write share one transaction, so two writers that read the same revision cannot both
 * land: the second one finds the changed revision and gets a `ConflictError`.
 */
export function writeRecordIfMatch<T>(
  table: DocumentTable,
  kind: string,
  id: string,
  value: T,
  columns: ColumnValues,
  expectedRev: string | undefined,
  label: string,
): StoredRecord<T> {
  return table.transaction(() => {
    const row = table.fetch(kind, id)
    if (expectedRev === undefined) {
      if (row) {
        throw new ConflictError(id, `${label} ${id} already exists - the guarded write expected a document that is not there.`)
      }
    } else if (!row || revisionOf(id, row.rev) !== expectedRev) {
      const stored = row ? revisionOf(id, row.rev) : "none"
      throw new ConflictError(
        id,
        `${label} ${id} changed before the write landed (expected revision ${expectedRev}, stored revision ${stored}).`,
      )
    }
    const rev = nextRevision(table, kind, id)
    const payload = JSON.stringify(value)
    table.upsert(kind, id, rev, payload, columns)
    return { value: JSON.parse(payload) as T, rev: revisionOf(id, rev) }
  })
}

/** The documents of the kind that match the filter, in the given order. */
export function listRecords<T = unknown>(
  table: DocumentTable,
  kind: string,
  where: string,
  params: (string | number | null)[],
  orderBy: string,
  limit?: number,
): StoredRecord<T>[] {
  return table
    .query(kind, where, params, orderBy, limit)
    .map((row) => ({ value: JSON.parse(row.payload) as T, rev: revisionOf(row.id, row.rev) }))
}

/** The revision the next write of the document gets. */
function nextRevision(table: DocumentTable, kind: string, id: string): number {
  const row = table.fetch(kind, id)
  return (row?.rev ?? 0) + 1
}
