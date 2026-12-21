import { type MessageRecord } from "../core/model.js"
import type { MessageState } from "../core/states.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import {
  ConflictError,
  StoreUnavailableError,
  assertMemorySchema,
  assertWorkSchema,
  type IncidentFilter,
  type Store,
  type StoreHealth,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"
import { assertSupportedSchema, stripCouchMeta, type CouchDoc } from "./couchdb-document.js"
import { CouchLedger } from "./couchdb-ledger.js"
import { CouchDbClient } from "./couchdb-client.js"

export interface CouchDBStoreOptions {
  url: string
  username?: string
  couchdbPassword?: string
  requestsDb?: string
  approvalsDb?: string
  /** Database of the tasks (default "rattorney_tasks"). */
  tasksDb?: string
  /** Database of the incidents (default "rattorney_incidents"). */
  incidentsDb?: string
  /** Database of the memories (default "rattorney_memories"). */
  memoriesDb?: string
  timeoutMs?: number
}

/**
 * CouchDB implementation of the Store interface (D9, D10, D12, revised D13).
 *
 * Uses Node's native `fetch` over CouchDB's standard HTTP+JSON API (zero external DB driver).
 * Works identically against local CouchDB (`http://127.0.0.1:5984`) or a remote CouchDB URL.
 *
 * The store holds the meaning of the documents - a message, a task, an incident, a memory -
 * and the transport (`CouchDbClient`) holds the conversation with the server.
 */
export class CouchDBStore extends CouchLedger implements Store {
  readonly url: string
  /** The address of the database - the commit gate names it when it refuses a commit. */
  readonly endpoint: string
  readonly requestsDb: string
  protected readonly approvalsDb: string
  readonly tasksDb: string
  readonly incidentsDb: string
  readonly memoriesDb: string
  private readonly client: CouchDbClient

  constructor(options: CouchDBStoreOptions) {
    super()
    this.url = options.url.replace(/\/+$/, "")
    this.endpoint = this.url
    this.requestsDb = options.requestsDb ?? "rattorney_requests"
    this.approvalsDb = options.approvalsDb ?? "rattorney_approvals"
    this.tasksDb = options.tasksDb ?? "rattorney_tasks"
    this.incidentsDb = options.incidentsDb ?? "rattorney_incidents"
    this.memoriesDb = options.memoriesDb ?? "rattorney_memories"
    this.client = new CouchDbClient({
      url: this.url,
      username: options.username,
      couchdbPassword: options.couchdbPassword,
      timeoutMs: options.timeoutMs,
    })
  }

  /** Idempotently create databases and Mango indexes (including audit-ready indexes). */
  async init(): Promise<void> {
    await this.client.ensureDatabase(this.requestsDb)
    await this.client.ensureDatabase(this.approvalsDb)
    await this.client.ensureDatabase(this.tasksDb)
    await this.client.ensureDatabase(this.incidentsDb)
    await this.client.ensureDatabase(this.memoriesDb)

    await this.client.ensureIndex(this.requestsDb, "idx-session-stamp", ["type", "session", "stamp"])
    await this.client.ensureIndex(this.requestsDb, "idx-state", ["type", "state"])
    await this.client.ensureIndex(this.requestsDb, "idx-repo", ["type", "repo"])
    // The worktrees of one repository share this key - the query that finds their records.
    await this.client.ensureIndex(this.requestsDb, "idx-repo-common", ["type", "repoCommon"])
    await this.client.ensureIndex(this.approvalsDb, "idx-type-repo", ["type", "repo"])
    // The ledger is content-addressed: this index answers whether a tree was approved.
    await this.client.ensureIndex(this.approvalsDb, "idx-type-repo-tree", ["type", "repo", "tree"])
    // The query that asks about a tree in any repository - the answer for a content that
    // moves from one repository into another.
    await this.client.ensureIndex(this.approvalsDb, "idx-type-tree", ["type", "tree"])
    // The ready-task query filters on project and chain, the claim query on status.
    await this.client.ensureIndex(this.tasksDb, "idx-project-chain", ["type", "project", "chain"])
    await this.client.ensureIndex(this.tasksDb, "idx-status", ["type", "status"])
    await this.client.ensureIndex(this.incidentsDb, "idx-project", ["type", "project"])
    await this.client.ensureIndex(this.incidentsDb, "idx-status", ["type", "status"])
    // A recall filters on the date and on the tags of a memory.
    await this.client.ensureIndex(this.memoriesDb, "idx-date", ["type", "date"])
    await this.client.ensureIndex(this.memoriesDb, "idx-tags", ["type", "tags"])
  }

  async health(): Promise<StoreHealth> {
    try {
      const root = await this.client.request("GET", "/")
      if (root.status !== 200) {
        return { ok: false, backend: "couchdb", endpoint: this.url, detail: `HTTP ${root.status}` }
      }
      const reqDb = await this.client.request("GET", `/${encodeURIComponent(this.requestsDb)}`)
      const appDb = await this.client.request("GET", `/${encodeURIComponent(this.approvalsDb)}`)
      const taskDb = await this.client.request("GET", `/${encodeURIComponent(this.tasksDb)}`)
      const incidentDb = await this.client.request("GET", `/${encodeURIComponent(this.incidentsDb)}`)
      const memoriesDb = await this.client.request("GET", `/${encodeURIComponent(this.memoriesDb)}`)
      const ready =
        reqDb.status === 200 &&
        appDb.status === 200 &&
        taskDb.status === 200 &&
        incidentDb.status === 200 &&
        memoriesDb.status === 200
      return {
        ok: ready,
        backend: "couchdb",
        endpoint: this.url,
        detail: ready
          ? `couchdb ${String(root.data.version ?? "")} (dbs ready)`
          : `databases missing (run "rattorney store init"): requests=${reqDb.status} approvals=${appDb.status} tasks=${taskDb.status} incidents=${incidentDb.status} memories=${memoriesDb.status}`,
      }
    } catch (err) {
      return {
        ok: false,
        backend: "couchdb",
        endpoint: this.url,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /** Write a document, replacing an older revision of the same id. */
  protected async upsert(db: string, id: string, payload: Record<string, unknown>): Promise<void> {
    await this.client.upsert(db, id, payload)
  }

  /** One document by its id, with the schema of the message records checked. */
  protected async getDoc(db: string, id: string): Promise<CouchDoc | undefined> {
    return this.client.getDoc(db, id)
  }

  /** Remove a document. */
  protected async deleteDoc(db: string, id: string): Promise<void> {
    await this.client.deleteDoc(db, id)
  }

  /** The documents that match a selector, without the CouchDB metadata. */
  protected async findDocs<T extends object>(
    db: string,
    selector: Record<string, unknown>,
    limit?: number,
  ): Promise<T[]> {
    return this.client.findDocs<T>(db, selector, limit)
  }

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    assertSupportedSchema(record, record.id)
    await this.upsert(this.requestsDb, record.id, record as unknown as Record<string, unknown>)
    return record
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    const doc = await this.client.getDoc(this.requestsDb, id)
    if (!doc) return undefined
    return { value: stripCouchMeta<MessageRecord>(doc), rev: typeof doc._rev === "string" ? doc._rev : undefined }
  }

  /**
   * Guarded write of a message record - the message twin of `putTaskIfMatch`.
   *
   * CouchDB refuses the write when the revision moved on (HTTP 409), so the writer that lost
   * the race reads the record again and merges its change into the fresh one.
   */
  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    assertSupportedSchema(record, record.id)
    await this.client.putDocIfMatch(
      this.requestsDb,
      record.id,
      record as unknown as Record<string, unknown>,
      expectedRev,
    )
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    const docs = await this.findDocs<MessageRecord>(this.requestsDb, {
      type: "message",
      session: sessionId,
    })
    return docs.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  async listAllMessages(filter?: { state?: MessageState; repo?: string; repoCommon?: string }): Promise<MessageRecord[]> {
    const selector: Record<string, unknown> = { type: "message" }
    if (filter?.state) selector.state = filter.state
    if (filter?.repo) selector.repo = filter.repo
    if (filter?.repoCommon) selector.repoCommon = filter.repoCommon
    const docs = await this.findDocs<MessageRecord>(this.requestsDb, selector)
    return docs.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    const docs = await this.findDocs<MessageRecord>(
      this.requestsDb,
      {
        type: "message",
        requests: { $elemMatch: { id: requestId } },
      },
      1,
    )
    return docs[0]
  }

  async putTask(task: Task): Promise<Task> {
    assertWorkSchema(task, task.id)
    await this.upsert(this.tasksDb, task.id, task as unknown as Record<string, unknown>)
    return task
  }

  async getTask(id: string): Promise<StoredDoc<Task> | undefined> {
    const doc = await this.client.getRawDoc(this.tasksDb, id)
    if (!doc) return undefined
    assertWorkSchema(doc as { schemaVersion?: number; id?: string }, id)
    return { value: stripCouchMeta<Task>(doc), rev: typeof doc._rev === "string" ? doc._rev : undefined }
  }

  async listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]> {
    const selector: Record<string, unknown> = { type: "task" }
    if (filter?.project) selector.project = filter.project
    if (filter?.chain) selector.chain = filter.chain
    if (filter?.statuses !== undefined) {
      if (filter.statuses.length === 0) return []
      if (filter.status) {
        if (!filter.statuses.includes(filter.status)) return []
        selector.status = filter.status
      } else {
        selector.status = { $in: [...filter.statuses] }
      }
    } else if (filter?.status) {
      selector.status = filter.status
    }
    if (filter?.ids !== undefined) {
      if (filter.ids.length === 0) return []
      selector._id = { $in: [...filter.ids] }
    }
    const docs = await this.client.findWorkDocs<Task>(this.tasksDb, selector)
    return docs.sort((a, b) =>
      a.value.createdAt < b.value.createdAt ? -1 : a.value.createdAt > b.value.createdAt ? 1 : 0,
    )
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(task, task.id)
    await this.client.putDocIfMatch(
      this.tasksDb,
      task.id,
      task as unknown as Record<string, unknown>,
      expectedRev,
    )
  }

  async putIncident(incident: Incident): Promise<Incident> {
    assertWorkSchema(incident, incident.id)
    await this.upsert(this.incidentsDb, incident.id, incident as unknown as Record<string, unknown>)
    return incident
  }

  async getIncident(id: string): Promise<StoredDoc<Incident> | undefined> {
    const doc = await this.client.getRawDoc(this.incidentsDb, id)
    if (!doc) return undefined
    assertWorkSchema(doc as { schemaVersion?: number; id?: string }, id)
    return { value: stripCouchMeta<Incident>(doc), rev: typeof doc._rev === "string" ? doc._rev : undefined }
  }

  async listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]> {
    const selector: Record<string, unknown> = { type: "incident" }
    if (filter?.project) selector.project = filter.project
    if (filter?.status) selector.status = filter.status
    const docs = await this.client.findWorkDocs<Incident>(this.incidentsDb, selector)
    return docs.sort((a, b) =>
      a.value.createdAt < b.value.createdAt ? -1 : a.value.createdAt > b.value.createdAt ? 1 : 0,
    )
  }

  async putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(incident, incident.id)
    await this.client.putDocIfMatch(
      this.incidentsDb,
      incident.id,
      incident as unknown as Record<string, unknown>,
      expectedRev,
    )
  }

  /**
   * Create a memory - never an update.
   *
   * The write is refused when the id exists: a memory is a state from the past, and a memory
   * that turns out to be wrong is superseded by a *new* memory that names the old one, not
   * overwritten. That rule lives in the store, not in the discipline of whoever writes.
   */
  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    assertMemorySchema(memory, memory.id)
    const docPath = `/${encodeURIComponent(this.memoriesDb)}/${encodeURIComponent(memory.id)}`
    const existing = await this.client.request("GET", docPath)
    if (existing.status === 200) {
      throw new ConflictError(
        memory.id,
        `Memory ${memory.id} already exists - a memory is superseded by a new one, never overwritten.`,
      )
    }
    const created = await this.client.request("PUT", docPath, { ...memory, _id: memory.id })
    if (created.status === 409) {
      throw new ConflictError(
        memory.id,
        `Memory ${memory.id} already exists - a memory is superseded by a new one, never overwritten.`,
      )
    }
    if (created.status !== 201 && created.status !== 202) {
      throw new StoreUnavailableError(
        `Writing the memory ${memory.id} failed: HTTP ${created.status} ${JSON.stringify(created.data)}`,
      )
    }
    return {
      value: memory,
      rev: typeof created.data?._rev === "string" ? created.data._rev : undefined,
    }
  }

  async getMemory(id: string): Promise<StoredDoc<Memory> | undefined> {
    const doc = await this.client.getRawDoc(this.memoriesDb, id)
    if (!doc) return undefined
    assertMemorySchema(doc as { schemaVersion?: number; id?: string }, id)
    return {
      value: stripCouchMeta<Memory>(doc),
      rev: typeof doc._rev === "string" ? doc._rev : undefined,
    }
  }

  async listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    const selector: Record<string, unknown> = { type: "memory" }
    if (filter?.tags?.length) selector.tags = { $all: filter.tags }
    if (filter?.since || filter?.until) {
      const range: Record<string, string> = {}
      if (filter.since) range.$gte = filter.since
      if (filter.until) range.$lte = filter.until
      selector.date = range
    }
    if (filter?.supersedes) selector.supersedes = { $elemMatch: { $eq: filter.supersedes } }
    const docs = await this.client.findMemoryDocs<Memory>(this.memoriesDb, selector)
    // The order is the date of the memory and then its id: the order has to be the same in
    // every store, and a millisecond is too coarse to order two memories written at once.
    return docs.sort((a, b) => {
      if (a.value.date !== b.value.date) return a.value.date < b.value.date ? -1 : 1
      return a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0
    })
  }

  /**
   * Drop test databases (only intended for isolated test cleanup).
   *
   * The guard refuses every database whose name does not carry "test": a cleanup that
   * reaches the production databases destroys the records of the running work, and the
   * caller of a cleanup cannot see which databases it names. A refused cleanup leaks a
   * test database - that is the cheap mistake; the other one is not recoverable.
   */
  async destroyDatabases(): Promise<void> {
    const production = [
      this.requestsDb,
      this.approvalsDb,
      this.tasksDb,
      this.incidentsDb,
      this.memoriesDb,
    ].filter((db) => !db.toLowerCase().includes("test"))
    if (production.length > 0) {
      throw new Error(
        `Refused to destroy the database(s) ${production.join(", ")}: only a database whose name carries "test" may be destroyed.`,
      )
    }
    await this.client.request("DELETE", `/${encodeURIComponent(this.requestsDb)}`)
    await this.client.request("DELETE", `/${encodeURIComponent(this.approvalsDb)}`)
    await this.client.request("DELETE", `/${encodeURIComponent(this.tasksDb)}`)
    await this.client.request("DELETE", `/${encodeURIComponent(this.incidentsDb)}`)
    await this.client.request("DELETE", `/${encodeURIComponent(this.memoriesDb)}`)
  }
}
