import { assertMemorySchema, assertWorkSchema, assertWorkerStatusSchema, StoreUnavailableError, type ChangeDb, type ChangeFeed } from "./types.js"
import { stripCouchMeta, type CouchDoc } from "./couchdb-document.js"
import type { CouchDbClient } from "./couchdb-client.js"

/**
 * The change feed of CouchDB - the delta of a database.
 *
 * The `_changes` feed of a database is the authority of the deltas: `since` names the
 * sequence the caller already has, and the answer carries the changed documents with their
 * revisions, the tombstones of the deleted ones, and the sequence (`last_seq`) the next
 * call starts from. Without `since` the feed starts at the beginning - the full pull, in
 * the terms of the feed.
 *
 * The default style of the feed is `main_only`: one row per document, with its newest
 * revision. That is what a snapshot wants - the state of every document, not its history.
 */

/** One row of the `_changes` feed, as the server sends it. */
interface CouchChangeRow {
  seq?: unknown
  id?: unknown
  deleted?: unknown
  doc?: Record<string, unknown>
  changes?: Array<{ rev?: unknown }>
}

/** One change of the `_changes` feed, as the transport reads it. */
export interface CouchChange {
  id: string
  seq: string
  rev?: string
  deleted: boolean
  doc?: Record<string, unknown>
}

/** The answer of the `_changes` feed: the changes and the sequence of the next call. */
export interface CouchChangeFeed {
  cursor: string
  results: CouchChange[]
}

/** The changes of a database since a sequence, with the documents of the changes. */
export async function fetchChanges(
  client: CouchDbClient,
  db: string,
  since: string | undefined,
): Promise<CouchChangeFeed> {
  const from = since && since.trim() ? since.trim() : "0"
  const res = await client.request(
    "GET",
    `/${encodeURIComponent(db)}/_changes?since=${encodeURIComponent(from)}&include_docs=true`,
  )
  if (res.status !== 200) {
    throw new StoreUnavailableError(
      `CouchDB _changes failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
    )
  }
  const rows = Array.isArray(res.data.results) ? (res.data.results as CouchChangeRow[]) : []
  const results: CouchChange[] = []
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : ""
    if (!id || id.startsWith("_design/")) continue
    const doc = row.doc as Record<string, unknown> | undefined
    const deleted = row.deleted === true || doc?._deleted === true
    const rev = revisionOfRow(row)
    results.push({
      id,
      seq: typeof row.seq === "string" ? row.seq : String(row.seq ?? ""),
      ...(rev ? { rev } : {}),
      deleted,
      ...(deleted || !doc ? {} : { doc }),
    })
  }
  const lastSeq = res.data.last_seq
  const cursor =
    typeof lastSeq === "string"
      ? lastSeq
      : typeof lastSeq === "number"
        ? String(lastSeq)
        : (results[results.length - 1]?.seq ?? from)
  return { cursor, results }
}

/**
 * The changes of the feed in the terms of the store interface.
 *
 * The document of the feed is a raw CouchDB document: the fields CouchDB owns are stripped,
 * and the schema of the work database is checked, exactly as a listing of the database does
 * it. A change without a document is neither an upsert nor a deletion - the caller decides
 * what to do with it.
 */
export function toChangeFeed(db: ChangeDb, feed: CouchChangeFeed): ChangeFeed {
  return {
    cursor: feed.cursor,
    results: feed.results.map((change) => {
      if (change.deleted) {
        return { id: change.id, seq: change.seq, ...(change.rev ? { rev: change.rev } : {}), deleted: true }
      }
      if (!change.doc) {
        return { id: change.id, seq: change.seq, ...(change.rev ? { rev: change.rev } : {}), deleted: false }
      }
      const value = stripCouchMeta<Record<string, unknown>>(change.doc as CouchDoc)
      if (db === "memories") assertMemorySchema(value, change.id)
      else if (db === "workers") assertWorkerStatusSchema(value, change.id)
      else assertWorkSchema(value, change.id)
      return {
        id: change.id,
        seq: change.seq,
        ...(change.rev ? { rev: change.rev } : {}),
        deleted: false,
        doc: value,
      }
    }),
  }
}

/** The revision of a change row - the `changes` array of the feed, or the document itself. */
function revisionOfRow(row: CouchChangeRow): string | undefined {
  const fromChanges = row.changes?.[0]?.rev
  if (typeof fromChanges === "string") return fromChanges
  const fromDoc = row.doc?._rev
  return typeof fromDoc === "string" ? fromDoc : undefined
}
