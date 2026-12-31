import {
  ConflictError,
  StoreUnavailableError,
  assertMemorySchema,
  assertWorkSchema,
  type StoredDoc,
} from "./types.js"
import { assertSupportedSchema, stripCouchMeta, type CouchDoc } from "./couchdb-document.js"
import { fetchChanges, type CouchChangeFeed } from "./couchdb-feed.js"
import { storeHeaders } from "./http-headers.js"

export interface CouchDbClientOptions {
  url: string
  username?: string
  couchdbPassword?: string
  timeoutMs?: number
}

/**
 * The transport of the CouchDB store: one HTTP+JSON conversation with the server.
 *
 * The class knows nothing about the documents of the contract - a message, a task, an
 * incident, a memory. It knows how to reach a database, how to write a document, how to
 * read one and how to search. The store composes it with the meaning of the documents.
 */
export class CouchDbClient {
  readonly url: string
  private readonly authHeader?: string
  private readonly timeoutMs: number

  constructor(options: CouchDbClientOptions) {
    this.url = options.url.replace(/\/+$/, "")
    this.timeoutMs = options.timeoutMs ?? 5000
    if (options.username !== undefined && options.couchdbPassword !== undefined) {
      const encoded = Buffer.from(`${options.username}:${options.couchdbPassword}`, "utf8").toString("base64")
      this.authHeader = `Basic ${encoded}`
    }
  }

  /** One call against the server, with the answer parsed as JSON when it is JSON. */
  async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const headers = storeHeaders(this.authHeader, body !== undefined ? "application/json" : undefined)

    try {
      // connection: outside — CouchDB
      const res = await fetch(`${this.url}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      const text = await res.text()
      let data: Record<string, unknown> = {}
      if (text) {
        try {
          data = JSON.parse(text) as Record<string, unknown>
        } catch {
          data = { raw: text }
        }
      }
      if (res.status >= 500) {
        throw new StoreUnavailableError(`CouchDB returned HTTP ${res.status} on ${method} ${path}: ${text.slice(0, 200)}`)
      }
      return { status: res.status, data }
    } catch (err) {
      if (err instanceof StoreUnavailableError) throw err
      throw new StoreUnavailableError(
        `CouchDB unreachable at ${this.url} (${method} ${path}): ${err instanceof Error ? err.message : String(err)}`,
        err,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  /** Create a database; a database that is already there is not an error. */
  async ensureDatabase(db: string): Promise<void> {
    const res = await this.request("PUT", `/${encodeURIComponent(db)}`)
    if (res.status !== 201 && res.status !== 202 && res.status !== 412) {
      throw new StoreUnavailableError(
        `Failed to create CouchDB database "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
  }

  /** Create a Mango index; an index that is already there is not an error. */
  async ensureIndex(
    db: string,
    name: string,
    fields: string[],
    partialFilterSelector?: Record<string, unknown>,
  ): Promise<void> {
    const index: Record<string, unknown> = {
      fields,
      ...(partialFilterSelector ? { partial_filter_selector: partialFilterSelector } : {}),
    }
    const res = await this.request("POST", `/${encodeURIComponent(db)}/_index`, {
      index,
      name,
      type: "json",
    })
    if (res.status !== 200 && res.status !== 201) {
      throw new StoreUnavailableError(
        `Failed to create CouchDB index "${name}" on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
  }

  /** Upsert a document by `_id` with optimistic MVCC `_rev` fetch & conflict retry. */
  async upsert(db: string, id: string, payload: Record<string, unknown>): Promise<void> {
    const docPath = `/${encodeURIComponent(db)}/${encodeURIComponent(id)}`
    for (let attempt = 0; attempt < 4; attempt++) {
      const existing = await this.request("GET", docPath)
      const body: CouchDoc = { ...payload, _id: id }
      if (existing.status === 200 && typeof existing.data._rev === "string") {
        assertSupportedSchema(existing.data as { schemaVersion?: number; id?: string }, id)
        body._rev = existing.data._rev
      } else if (existing.status !== 404) {
        throw new StoreUnavailableError(`Unexpected HTTP ${existing.status} reading ${docPath}`)
      }

      const saved = await this.request("PUT", docPath, body)
      if (saved.status === 201 || saved.status === 202) return
      if (saved.status === 409) continue
      throw new StoreUnavailableError(
        `Failed to write ${docPath}: HTTP ${saved.status} ${JSON.stringify(saved.data)}`,
      )
    }
    throw new StoreUnavailableError(`Conflict retry limit exceeded writing ${docPath}`)
  }

  /** One document by its id, with the schema of the message records checked. */
  async getDoc(db: string, id: string): Promise<CouchDoc | undefined> {
    const doc = await this.getRawDoc(db, id)
    if (!doc) return undefined
    assertSupportedSchema(doc as { schemaVersion?: number; id?: string }, id)
    return doc
  }

  /** Read a document without the schema check of the message records. */
  async getRawDoc(db: string, id: string): Promise<CouchDoc | undefined> {
    const docPath = `/${encodeURIComponent(db)}/${encodeURIComponent(id)}`
    const res = await this.request("GET", docPath)
    if (res.status === 404) return undefined
    if (res.status !== 200) {
      throw new StoreUnavailableError(`Unexpected HTTP ${res.status} reading ${docPath}`)
    }
    return res.data as CouchDoc
  }

  async deleteDoc(db: string, id: string): Promise<void> {
    const doc = await this.getDoc(db, id)
    if (!doc || !doc._rev) return
    const docPath = `/${encodeURIComponent(db)}/${encodeURIComponent(id)}?rev=${encodeURIComponent(doc._rev)}`
    const res = await this.request("DELETE", docPath)
    if (res.status !== 200 && res.status !== 202 && res.status !== 404) {
      throw new StoreUnavailableError(`Failed to delete ${id}: HTTP ${res.status}`)
    }
  }

  /** The documents that match a selector, without the CouchDB metadata. */
  async findDocs<T extends object>(
    db: string,
    selector: Record<string, unknown>,
    limit = 10000,
  ): Promise<T[]> {
    const res = await this.request("POST", `/${encodeURIComponent(db)}/_find`, { selector, limit })
    if (res.status !== 200) {
      throw new StoreUnavailableError(
        `CouchDB _find failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
    const docs = Array.isArray(res.data.docs) ? (res.data.docs as CouchDoc[]) : []
    return docs.map((doc) => {
      assertSupportedSchema(doc as { schemaVersion?: number; id?: string }, String(doc._id ?? ""))
      return stripCouchMeta<T>(doc)
    })
  }

  /**
   * Guarded write: the document lands only while the stored revision still equals
   * `expectedRev` (undefined = the document must not exist yet).
   *
   * A `409 Conflict` from CouchDB is the same answer as a revision that moved on: the
   * write did not land, and the caller has to read again.
   */
  async putDocIfMatch(
    db: string,
    id: string,
    payload: Record<string, unknown>,
    expectedRev: string | undefined,
  ): Promise<void> {
    const docPath = `/${encodeURIComponent(db)}/${encodeURIComponent(id)}`
    const existing = await this.request("GET", docPath)
    if (existing.status === 404) {
      if (expectedRev !== undefined) throw new ConflictError(id, `Document ${id} was removed before the write landed.`)
      const created = await this.request("PUT", docPath, { ...payload, _id: id })
      if (created.status === 201 || created.status === 202) return
      if (created.status === 409) throw new ConflictError(id, `Document ${id} was created before the write landed.`)
      throw new StoreUnavailableError(
        `Failed to write ${docPath}: HTTP ${created.status} ${JSON.stringify(created.data)}`,
      )
    }
    if (existing.status !== 200) {
      throw new StoreUnavailableError(`Unexpected HTTP ${existing.status} reading ${docPath}`)
    }
    const currentRev = typeof existing.data._rev === "string" ? existing.data._rev : undefined
    if (expectedRev === undefined || currentRev !== expectedRev) {
      throw new ConflictError(id, `Document ${id} changed before the write landed.`)
    }
    const updated = await this.request("PUT", docPath, { ...payload, _id: id, _rev: expectedRev })
    if (updated.status === 201 || updated.status === 202) return
    if (updated.status === 409) throw new ConflictError(id, `Document ${id} changed before the write landed.`)
    throw new StoreUnavailableError(
      `Failed to write ${docPath}: HTTP ${updated.status} ${JSON.stringify(updated.data)}`,
    )
  }

  /** Query the work databases and keep the revision of every document. */
  async findWorkDocs<T extends object>(
    db: string,
    selector: Record<string, unknown>,
  ): Promise<StoredDoc<T>[]> {
    const res = await this.request("POST", `/${encodeURIComponent(db)}/_find`, { selector, limit: 10000 })
    if (res.status !== 200) {
      throw new StoreUnavailableError(
        `CouchDB _find failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
    const docs = Array.isArray(res.data.docs) ? (res.data.docs as CouchDoc[]) : []
    return docs.map((doc) => {
      assertWorkSchema(doc as { schemaVersion?: number; id?: string }, String(doc._id ?? ""))
      return {
        value: stripCouchMeta<T>(doc),
        rev: typeof doc._rev === "string" ? doc._rev : undefined,
      }
    })
  }

  /** Fetch documents whose `_id` starts with `prefix` via an O(1) `_all_docs` range seek. */
  async getDocsByPrefix<T extends object>(db: string, prefix: string): Promise<T[]> {
    const startkey = encodeURIComponent(JSON.stringify(prefix))
    const endkey = encodeURIComponent(JSON.stringify(`${prefix}\ufff0`))
    const res = await this.request(
      "GET",
      `/${encodeURIComponent(db)}/_all_docs?include_docs=true&startkey=${startkey}&endkey=${endkey}`,
    )
    if (res.status !== 200) {
      throw new StoreUnavailableError(
        `CouchDB _all_docs prefix lookup failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
    const rows = Array.isArray(res.data.rows) ? (res.data.rows as Array<{ doc?: CouchDoc | null }>) : []
    const out: T[] = []
    for (const row of rows) {
      if (!row.doc || row.doc._deleted) continue
      assertSupportedSchema(row.doc as { schemaVersion?: number; id?: string }, String(row.doc._id ?? ""))
      out.push(stripCouchMeta<T>(row.doc))
    }
    return out
  }

  /** List non-design document `_id` keys via `_all_docs` without loading document bodies. */
  async listDocIds(db: string): Promise<string[]> {
    const res = await this.request("GET", `/${encodeURIComponent(db)}/_all_docs`)
    if (res.status !== 200) {
      throw new StoreUnavailableError(
        `CouchDB _all_docs key listing failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
    const rows = Array.isArray(res.data.rows)
      ? (res.data.rows as Array<{ id?: unknown; value?: { deleted?: boolean } }>)
      : []
    const out: string[] = []
    for (const row of rows) {
      if (typeof row.id !== "string" || row.id.startsWith("_design/") || row.value?.deleted) continue
      out.push(row.id)
    }
    return out
  }

  /** Fetch work documents by exact `_id` keys via `_all_docs` without scanning the database. */
  async getWorkDocsByKeys<T extends object>(db: string, keys: readonly string[]): Promise<StoredDoc<T>[]> {
    if (keys.length === 0) return []
    const res = await this.request("POST", `/${encodeURIComponent(db)}/_all_docs?include_docs=true`, {
      keys: [...keys],
    })
    if (res.status !== 200) {
      throw new StoreUnavailableError(
        `CouchDB _all_docs keys lookup failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
    const rows = Array.isArray(res.data.rows) ? (res.data.rows as Array<{ doc?: CouchDoc | null }>) : []
    const out: StoredDoc<T>[] = []
    for (const row of rows) {
      if (!row.doc || row.doc._deleted) continue
      assertWorkSchema(row.doc as { schemaVersion?: number; id?: string }, String(row.doc._id ?? ""))
      out.push({
        value: stripCouchMeta<T>(row.doc),
        rev: typeof row.doc._rev === "string" ? row.doc._rev : undefined,
      })
    }
    return out
  }

  /** Query the memory database and keep the revision of every document. */
  async findMemoryDocs<T extends object>(
    db: string,
    selector: Record<string, unknown>,
  ): Promise<StoredDoc<T>[]> {
    const res = await this.request("POST", `/${encodeURIComponent(db)}/_find`, {
      selector,
      limit: 10000,
    })
    if (res.status !== 200) {
      throw new StoreUnavailableError(
        `CouchDB _find failed on "${db}": HTTP ${res.status} ${JSON.stringify(res.data)}`,
      )
    }
    const docs = Array.isArray(res.data.docs) ? (res.data.docs as CouchDoc[]) : []
    return docs.map((doc) => {
      assertMemorySchema(doc as { schemaVersion?: number; id?: string }, String(doc._id ?? ""))
      return {
        value: stripCouchMeta<T>(doc),
        rev: typeof doc._rev === "string" ? doc._rev : undefined,
      }
    })
  }

  /**
   * The changes of a database since a sequence - the `_changes` feed of CouchDB.
   *
   * The feed is the delta of the database: the changed documents with their revisions, the
   * tombstones of the deleted ones, and the sequence the next call starts from.
   */
  async changesSince(db: string, since: string | undefined): Promise<CouchChangeFeed> {
    return await fetchChanges(this, db, since)
  }
}
