import { type MessageRecord } from "../core/model.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import type { WorkerStatus } from "../core/worker-status.js"
import {
  ConflictError, StoreUnavailableError, assertMemorySchema, assertWorkSchema,
  type ChangeDb, type ChangeFeed, type IncidentFilter, type MessageFilter,
  type Store, type StoreHealth, type StoredDoc, type TaskFilter,
} from "./types.js"
import { matchesIncident, matchesMessage, matchesTask } from "./offline/filters.js"
import { assertSupportedSchema, stripCouchMeta, type CouchDoc } from "./couchdb-document.js"
import { destroyTestDatabases } from "./couchdb-cleanup.js"
import { toChangeFeed } from "./couchdb-feed.js"
import {
  OPEN_REQUEST_SELECTOR,
  buildExcludeChainsMangoClause,
  checkCouchDatabasesHealth,
  ensureCouchDatabasesAndIndexes,
} from "./couchdb-indexes.js"
import { CouchLedger } from "./couchdb-ledger.js"
import { putCouchWorkerStatus, getCouchWorkerStatus, listCouchWorkerStatuses } from "./couchdb-workers.js"
import { CouchDbClient } from "./couchdb-client.js"

/** Extracts the message stamp prefix from canonical `<stamp>_r<n>` request IDs. */
const CANONICAL_REQUEST_ID_STAMP = /^(.+)_r\d+$/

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
  /** Database of external worker status heartbeats (default "rattorney_workers"). */
  workersDb?: string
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
  readonly workersDb: string
  private readonly client: CouchDbClient
  private initPromise?: Promise<void>

  constructor(options: CouchDBStoreOptions) {
    super()
    this.url = options.url.replace(/\/+$/, "")
    this.endpoint = this.url
    this.requestsDb = options.requestsDb ?? "rattorney_requests"
    this.approvalsDb = options.approvalsDb ?? "rattorney_approvals"
    this.tasksDb = options.tasksDb ?? "rattorney_tasks"
    this.incidentsDb = options.incidentsDb ?? "rattorney_incidents"
    this.memoriesDb = options.memoriesDb ?? "rattorney_memories"
    this.workersDb = options.workersDb ?? "rattorney_workers"
    this.client = new CouchDbClient({
      url: this.url,
      username: options.username,
      couchdbPassword: options.couchdbPassword,
      timeoutMs: options.timeoutMs,
    })
  }

  private databaseNames() {
    return {
      requestsDb: this.requestsDb,
      approvalsDb: this.approvalsDb,
      tasksDb: this.tasksDb,
      incidentsDb: this.incidentsDb,
      memoriesDb: this.memoriesDb,
      workersDb: this.workersDb,
    }
  }

  /** Idempotently create databases and Mango indexes once per process (retries after failure). */
  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = ensureCouchDatabasesAndIndexes(this.client, this.databaseNames()).catch((err) => {
        this.initPromise = undefined
        throw err
      })
    }
    await this.initPromise
  }

  async health(): Promise<StoreHealth> {
    return await checkCouchDatabasesHealth(this.client, this.url, this.databaseNames())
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
    // Include `stamp` so CouchDB Mango matches `idx-session-stamp` instead of scanning `_all_docs`.
    const docs = await this.findDocs<MessageRecord>(this.requestsDb, {
      type: "message",
      session: sessionId,
      stamp: { $gte: "" },
    })
    return docs.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  async listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]> {
    if (filter?.openOnly) {
      // Query the partial open-requests index directly (few active docs), then apply repo/state filters.
      const docs = await this.findDocs<MessageRecord>(this.requestsDb, {
        ...OPEN_REQUEST_SELECTOR,
        stamp: { $gte: "" },
      })
      return docs
        .filter((doc) => matchesMessage(doc, filter))
        .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
    }
    const selector: Record<string, unknown> = { type: "message" }
    if (filter?.state) selector.state = filter.state
    if (filter?.repo) selector.repo = filter.repo
    if (filter?.repoCommon) selector.repoCommon = filter.repoCommon
    const docs = await this.findDocs<MessageRecord>(this.requestsDb, selector)
    return docs.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    const match = CANONICAL_REQUEST_ID_STAMP.exec(requestId)
    if (match) {
      const candidates = await this.client.getDocsByPrefix<MessageRecord>(this.requestsDb, `msg:${match[1]}:`)
      const found = candidates.find((doc) => doc.requests?.some((r) => r.id === requestId))
      if (found) return found
    }
    const docs = await this.findDocs<MessageRecord>(
      this.requestsDb,
      { type: "message", requests: { $elemMatch: { id: requestId } } },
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
    const withExclusions = (selector: Record<string, unknown>): Record<string, unknown> => {
      if (!filter?.excludeChains?.length) return selector
      return {
        ...selector,
        ...buildExcludeChainsMangoClause(filter.excludeChains),
      }
    }
    let docs: StoredDoc<Task>[]
    if (filter?.ids !== undefined) {
      if (filter.ids.length === 0) return []
      const fetched = await this.client.getWorkDocsByKeys<Task>(this.tasksDb, [...new Set(filter.ids)])
      docs = fetched.filter((doc) => doc.value.type === "task" && matchesTask(doc.value, filter))
    } else if (filter?.claimSession) {
      const fetched = await this.client.findWorkDocs<Task>(this.tasksDb, withExclusions({ type: "task", "claim.sessionId": filter.claimSession }))
      docs = fetched.filter((doc) => matchesTask(doc.value, filter))
    } else if (filter?.claimedOnly) {
      const selector: Record<string, unknown> = { type: "task", "claim.sessionId": { $gt: "" } }
      if (filter.project) selector.project = filter.project
      if (filter.chain) selector.chain = filter.chain
      const fetched = await this.client.findWorkDocs<Task>(this.tasksDb, withExclusions(selector))
      docs = fetched.filter((doc) => matchesTask(doc.value, filter))
    } else if (filter?.statuses !== undefined) {
      const statuses = filter.status ? (filter.statuses.includes(filter.status) ? [filter.status] : []) : [...new Set(filter.statuses)]
      if (statuses.length === 0) return []
      const base = withExclusions({
        type: "task",
        ...(filter.project ? { project: filter.project } : {}),
        ...(filter.chain ? { chain: filter.chain } : {}),
        ...(filter.tags?.length ? { tags: { $all: [...filter.tags] } } : {}),
      })
      const batches = await Promise.all(statuses.map((status) => this.client.findWorkDocs<Task>(this.tasksDb, { ...base, status })))
      docs = batches.flat().filter((doc) => matchesTask(doc.value, filter))
    } else {
      const selector = withExclusions({
        type: "task",
        ...(filter?.project ? { project: filter.project } : {}),
        ...(filter?.chain ? { chain: filter.chain } : {}),
        ...(filter?.status ? { status: filter.status } : {}),
        ...(filter?.tags?.length ? { tags: { $all: [...filter.tags] } } : {}),
      })
      docs = (await this.client.findWorkDocs<Task>(this.tasksDb, selector)).filter((doc) => matchesTask(doc.value, filter))
    }
    return docs.sort((a, b) => (a.value.createdAt < b.value.createdAt ? -1 : a.value.createdAt > b.value.createdAt ? 1 : 0))
  }

  async listTaskIds(): Promise<string[]> {
    return await this.client.listDocIds(this.tasksDb)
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
    if (filter?.tags?.length) selector.tags = { $all: [...filter.tags] }
    const docs = (await this.client.findWorkDocs<Incident>(this.incidentsDb, selector)).filter((doc) =>
      matchesIncident(doc.value, filter),
    )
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

  /** Create an immutable memory (refuses overwriting an existing id; supersede instead). */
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
      rev: typeof created.data?.rev === "string" ? created.data.rev : undefined,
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
    if (filter?.kind) selector.kind = filter.kind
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

  putWorkerStatus(worker: WorkerStatus): Promise<WorkerStatus> { return putCouchWorkerStatus(this.client, this.workersDb, worker) }
  getWorkerStatus(id: string): Promise<StoredDoc<WorkerStatus> | undefined> { return getCouchWorkerStatus(this.client, this.workersDb, id) }
  listWorkerStatuses(): Promise<StoredDoc<WorkerStatus>[]> { return listCouchWorkerStatuses(this.client, this.workersDb) }

  async changesSince(db: ChangeDb, since: string | undefined): Promise<ChangeFeed> {
    const database =
      db === "tasks" ? this.tasksDb : db === "incidents" ? this.incidentsDb : db === "memories" ? this.memoriesDb : this.workersDb
    return toChangeFeed(db, await this.client.changesSince(database, since))
  }

  /** Drop test databases (refuses any database name without "test"). */
  async destroyDatabases(): Promise<void> {
    await destroyTestDatabases(this.client, this.databaseNames())
    this.initPromise = undefined
  }
}
