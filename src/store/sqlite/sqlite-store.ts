import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../../core/model.js"
import type { Incident, Task } from "../../core/work-model.js"
import type { Memory, MemoryFilter } from "../../core/memory-model.js"
import type { WorkerStatus } from "../../core/worker-status.js"
import {
  ConflictError, SchemaVersionError, assertMemorySchema, assertWorkSchema,
  type ApprovalToken, type CommitLedgerEntry, type IncidentFilter, type MessageFilter,
  type Store, type StoreHealth, type StoredDoc, type TaskFilter,
} from "../types.js"
import { hasOpenRequest } from "../offline/filters.js"
import { DocumentTable } from "./document-table.js"
import { KIND_INCIDENT, KIND_MEMORY, KIND_MESSAGE, KIND_TASK, createSchema } from "./schema.js"
import { incidentColumns, memoryColumns, messageColumns, taskColumns } from "./index-columns.js"
import { listRecords, readRecord, writeNewRecord, writeRecord, writeRecordIfMatch, writeRecordsIfMatch } from "./records.js"
import { SqliteLedger } from "./sqlite-ledger.js"
import { getSqliteWorkerStatus, listSqliteWorkerStatuses, putSqliteWorkerStatus } from "./sqlite-workers.js"

export interface SqliteStoreOptions {
  /** The path of the SQLite file - ":memory:" keeps the database in the process. */
  path: string
}

/**
 * The store that keeps the records in an embedded SQLite database.
 *
 * The database is the local first choice of Vision 2: it needs no server and no
 * credentials, so a fresh installation works without configuration. The file lives under
 * the state directory of the user by default, and the path is overridable.
 *
 * Every kind of document is a row of one table, and every write that has to land only
 * when nothing else changed since the read runs inside a write transaction: the revision
 * of the stored document is the guard, exactly as it is in the CouchDB store.
 */
export class SqliteStore implements Store {
  /** The path of the database file - the address of the store. */
  readonly endpoint: string
  private readonly db: DatabaseSync
  private readonly table: DocumentTable
  private readonly ledger: SqliteLedger

  constructor(options: SqliteStoreOptions) {
    this.endpoint = options.path
    if (options.path !== ":memory:") {
      mkdirSync(dirname(options.path), { recursive: true })
    }
    this.db = new DatabaseSync(options.path)
    // Several worktrees share one database file, so the writes of one process must not
    // block the reads of another, and a waiting writer waits instead of failing.
    // `synchronous = NORMAL` is crash-safe in WAL mode (matching `snapshot.ts`).
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec("PRAGMA synchronous = NORMAL")
    this.db.exec("PRAGMA busy_timeout = 5000")
    createSchema(this.db)
    this.table = new DocumentTable(this.db)
    this.ledger = new SqliteLedger(this.table)
  }

  async init(): Promise<void> {
    // The schema is created when the store is built; this keeps the promise of the
    // interface ("ensure databases and indexes exist") true for a store that was opened
    // before the schema of a newer version arrived.
    createSchema(this.db)
  }

  /** Close the database file - the handle of a store that is not used any more. */
  close(): void {
    this.db.close()
  }

  async health(): Promise<StoreHealth> {
    return { ok: true, backend: "sqlite", endpoint: this.endpoint }
  }

  // --- Request contract records ---

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    if (record.schemaVersion > RECORD_SCHEMA_VERSION) {
      throw new SchemaVersionError(record.schemaVersion, RECORD_SCHEMA_VERSION, record.id)
    }
    const saved = writeRecord(this.table, KIND_MESSAGE, record.id, record, messageColumns(record))
    return saved.value
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    const found = readRecord<MessageRecord>(this.table, KIND_MESSAGE, id)
    if (!found) return undefined
    if (found.value.schemaVersion > RECORD_SCHEMA_VERSION) {
      throw new SchemaVersionError(found.value.schemaVersion, RECORD_SCHEMA_VERSION, found.value.id)
    }
    return found
  }

  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    if (record.schemaVersion > RECORD_SCHEMA_VERSION) {
      throw new SchemaVersionError(record.schemaVersion, RECORD_SCHEMA_VERSION, record.id)
    }
    writeRecordIfMatch(
      this.table,
      KIND_MESSAGE,
      record.id,
      record,
      messageColumns(record),
      expectedRev,
      "Message",
    )
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    return listRecords<MessageRecord>(
      this.table,
      KIND_MESSAGE,
      "session = ?",
      [sessionId],
      "stamp ASC, rowid ASC",
    ).map((record) => record.value)
  }

  async listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]> {
    const where: string[] = []
    const params: (string | null)[] = []
    if (filter?.state) {
      where.push("state = ?")
      params.push(filter.state)
    }
    if (filter?.repo) {
      where.push("repo = ?")
      params.push(filter.repo)
    }
    if (filter?.repoCommon) {
      where.push("repo_common = ?")
      params.push(filter.repoCommon)
    }
    if (filter?.openOnly) {
      where.push("kind = 'message' AND (has_open_requests = '1' OR has_open_requests IS NULL)")
    }
    const rows = listRecords<MessageRecord>(
      this.table,
      KIND_MESSAGE,
      where.length > 0 ? where.join(" AND ") : "1 = 1",
      params,
      "stamp ASC, rowid ASC",
    ).map((record) => record.value)
    return filter?.openOnly ? rows.filter(hasOpenRequest) : rows
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    const found = listRecords<MessageRecord>(
      this.table,
      KIND_MESSAGE,
      "EXISTS (SELECT 1 FROM json_each(request_ids) WHERE value = ?)",
      [requestId],
      "rowid ASC",
      1,
    )
    return found[0]?.value
  }

  // --- Commit approval tokens & ledger ---

  async putApprovalToken(token: ApprovalToken): Promise<void> {
    await this.ledger.putApprovalToken(token)
  }

  async getApprovalToken(repo: string, pending = false): Promise<ApprovalToken | undefined> {
    return await this.ledger.getApprovalToken(repo, pending)
  }

  async deleteApprovalToken(repo: string, pending = false): Promise<void> {
    await this.ledger.deleteApprovalToken(repo, pending)
  }

  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    await this.ledger.recordApprovedCommit(entry)
  }

  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    return await this.ledger.isCommitApproved(repo, sha)
  }

  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    return await this.ledger.isTreeApproved(repo, tree)
  }

  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    return await this.ledger.isTreeApprovedAnywhere(tree)
  }

  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    return await this.ledger.listApprovedCommits(repo)
  }

  // --- Tasks ---

  async putTask(task: Task): Promise<Task> {
    assertWorkSchema(task, task.id)
    const saved = writeRecord(this.table, KIND_TASK, task.id, task, taskColumns(task))
    return saved.value
  }

  async getTask(id: string): Promise<StoredDoc<Task> | undefined> {
    const found = readRecord<Task>(this.table, KIND_TASK, id)
    if (!found) return undefined
    assertWorkSchema(found.value, id)
    return found
  }

  async listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]> {
    const where: string[] = []
    const params: (string | null)[] = []
    if (filter?.project) { where.push("project = ?"); params.push(filter.project) }
    if (filter?.chain) { where.push("chain = ?"); params.push(filter.chain) }
    if (filter?.excludeChains?.length) {
      where.push(`(chain IS NULL OR chain NOT IN (${filter.excludeChains.map(() => "?").join(", ")}))`)
      params.push(...filter.excludeChains)
    }
    if (filter?.status) { where.push("status = ?"); params.push(filter.status) }
    for (const tag of filter?.tags ?? []) {
      where.push("tags IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)")
      params.push(tag)
    }
    if (filter?.statuses !== undefined) {
      if (filter.statuses.length === 0) return []
      where.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`)
      params.push(...filter.statuses)
    }
    if (filter?.ids !== undefined) {
      if (filter.ids.length === 0) return []
      where.push(`id IN (${filter.ids.map(() => "?").join(", ")})`)
      params.push(...filter.ids)
    }
    const docs = listRecords<Task>(this.table, KIND_TASK, where.length > 0 ? where.join(" AND ") : "1 = 1", params, "created_at ASC, rowid ASC")
    return docs.filter((doc) => {
      if (filter?.claimSession && doc.value.claim?.sessionId !== filter.claimSession) return false
      if (filter?.claimedOnly && !doc.value.claim?.sessionId) return false
      return true
    })
  }

  async listTaskIds(): Promise<string[]> {
    return this.table.listIds(KIND_TASK)
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(task, task.id)
    writeRecordIfMatch(
      this.table,
      KIND_TASK,
      task.id,
      task,
      taskColumns(task),
      expectedRev,
      "Task",
    )
  }

  async putTasksIfMatch(
    entries: ReadonlyArray<{ readonly task: Task; readonly expectedRev: string | undefined }>,
  ): Promise<
    Array<{ readonly id: string; readonly ok: boolean; readonly conflict?: boolean; readonly detail?: string }>
  > {
    for (const entry of entries) assertWorkSchema(entry.task, entry.task.id)
    return writeRecordsIfMatch(
      this.table,
      KIND_TASK,
      entries.map((entry) => ({
        id: entry.task.id,
        value: entry.task,
        columns: taskColumns(entry.task),
        expectedRev: entry.expectedRev,
      })),
      "Task",
    )
  }

  // --- Incidents ---

  async putIncident(incident: Incident): Promise<Incident> {
    assertWorkSchema(incident, incident.id)
    const saved = writeRecord(this.table, KIND_INCIDENT, incident.id, incident, incidentColumns(incident))
    return saved.value
  }

  async getIncident(id: string): Promise<StoredDoc<Incident> | undefined> {
    const found = readRecord<Incident>(this.table, KIND_INCIDENT, id)
    if (!found) return undefined
    assertWorkSchema(found.value, id)
    return found
  }

  async listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]> {
    const where: string[] = []
    const params: (string | null)[] = []
    if (filter?.project) {
      where.push("project = ?")
      params.push(filter.project)
    }
    if (filter?.status) {
      where.push("status = ?")
      params.push(filter.status)
    }
    for (const tag of filter?.tags ?? []) {
      where.push("tags IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)")
      params.push(tag)
    }
    return listRecords<Incident>(
      this.table,
      KIND_INCIDENT,
      where.length > 0 ? where.join(" AND ") : "1 = 1",
      params,
      "created_at ASC, rowid ASC",
    )
  }

  async putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(incident, incident.id)
    writeRecordIfMatch(
      this.table,
      KIND_INCIDENT,
      incident.id,
      incident,
      incidentColumns(incident),
      expectedRev,
      "Incident",
    )
  }

  // --- Memories ---

  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    assertMemorySchema(memory, memory.id)
    return writeNewRecord(
      this.table,
      KIND_MEMORY,
      memory.id,
      memory,
      memoryColumns(memory),
      `Memory ${memory.id} already exists - a memory is superseded by a new one, never overwritten.`,
    )
  }

  async getMemory(id: string): Promise<StoredDoc<Memory> | undefined> {
    const found = readRecord<Memory>(this.table, KIND_MEMORY, id)
    if (!found) return undefined
    assertMemorySchema(found.value, id)
    return found
  }

  async listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    const where: string[] = []
    const params: (string | null)[] = []
    const add = (clause: string, value: string): void => { where.push(clause); params.push(value) }
    for (const tag of filter?.tags ?? []) add("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)", tag)
    if (filter?.kind) add("json_extract(payload, '$.kind') = ?", filter.kind)
    if (filter?.since) add("date >= ?", filter.since)
    if (filter?.until) add("date <= ?", filter.until)
    if (filter?.supersedes) add("EXISTS (SELECT 1 FROM json_each(supersedes) WHERE value = ?)", filter.supersedes)
    return listRecords<Memory>(
      this.table,
      KIND_MEMORY,
      where.length > 0 ? where.join(" AND ") : "1 = 1",
      params,
      "date ASC, id ASC",
    )
  }

  async putWorkerStatus(worker: WorkerStatus): Promise<WorkerStatus> { return putSqliteWorkerStatus(this.table, worker) }
  async getWorkerStatus(id: string): Promise<StoredDoc<WorkerStatus> | undefined> { return getSqliteWorkerStatus(this.table, id) }
  async listWorkerStatuses(): Promise<StoredDoc<WorkerStatus>[]> { return listSqliteWorkerStatuses(this.table) }
}
