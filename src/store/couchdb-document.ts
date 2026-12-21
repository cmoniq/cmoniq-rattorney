import { RECORD_SCHEMA_VERSION } from "../core/model.js"
import { SchemaVersionError } from "./types.js"

/**
 * The shape of a document in CouchDB.
 *
 * The revision (`_rev`) belongs to the storage, not to the logical object: the store carries
 * it beside the document, so the object keeps the shape its schema defines.
 */
export interface CouchDoc {
  _id: string
  _rev?: string
  [key: string]: unknown
}

/** The document without the fields CouchDB owns. */
export function stripCouchMeta<T extends object>(doc: CouchDoc): T {
  const copy: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(doc)) {
    if (k === "_id" || k === "_rev") continue
    copy[k] = v
  }
  return copy as T
}

/** Refuse a document whose schema version is newer than this package supports. */
export function assertSupportedSchema(doc: { schemaVersion?: number; id?: string }, fallbackId: string): void {
  if (typeof doc.schemaVersion === "number" && doc.schemaVersion > RECORD_SCHEMA_VERSION) {
    throw new SchemaVersionError(doc.schemaVersion, RECORD_SCHEMA_VERSION, doc.id ?? fallbackId)
  }
}
