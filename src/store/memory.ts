import { createHash } from "node:crypto"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../core/model.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import type { WorkerStatus } from "../core/worker-status.js"
import { ledgerKey, tokenKey } from "./document-keys.js"
import {
  ConflictError,
  SchemaVersionError,
  assertMemorySchema,
  assertWorkSchema,
  assertWorkerStatusSchema,
  type ApprovalToken,
  type ChangeDb,
  type ChangeEntry,
  type ChangeFeed,
  type CommitLedgerEntry,
  type IncidentFilter,
  type MessageFilter,
  type Store,
  type StoreHealth,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"
import { matchesIncident, matchesMessage, matchesTask } from "./offline/filters.js"

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** In-memory Store implementation for fast deterministic unit tests. */
export class MemoryStore implements Store {
  private readonly messages = new Map<string, { value: MessageRecord; rev: string }>()
  private readonly tokens = new Map<string, ApprovalToken>()
  private readonly commits = new Map<string, CommitLedgerEntry>()
  private readonly tasks = new Map<string, { value: Task; rev: string }>()
  private readonly incidents = new Map<string, { value: Incident; rev: string }>()
  private readonly memories = new Map<string, { value: Memory; rev: string }>()
  private readonly workers = new Map<string, { value: WorkerStatus; rev: string }>()
  /** The change log of every work database - the feed the snapshot pulls its deltas from. */
  private readonly changeLog = new Map<ChangeDb, ChangeEntry[]>()
  private revisionCounter = 0
  private changeCounter = 0

  async init(): Promise<void> {
    // Nothing to create in memory.
  }

  async health(): Promise<StoreHealth> {
    return { ok: true, backend: "memory" }
  }

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    if (record.schemaVersion > RECORD_SCHEMA_VERSION) {
      throw new SchemaVersionError(record.schemaVersion, RECORD_SCHEMA_VERSION, record.id)
    }
    const saved = clone(record)
    this.messages.set(saved.id, { value: saved, rev: this.nextRevision(saved.id) })
    return clone(saved)
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    const found = this.messages.get(id)
    if (!found) return undefined
    if (found.value.schemaVersion > RECORD_SCHEMA_VERSION) {
      throw new SchemaVersionError(found.value.schemaVersion, RECORD_SCHEMA_VERSION, found.value.id)
    }
    return { value: clone(found.value), rev: found.rev }
  }

  /**
   * Guarded write of a message record - the message twin of `putTaskIfMatch`.
   *
   * The revision is the guard: a writer that read the record before another writer changed
   * it gets a `ConflictError` instead of overwriting the change.
   */
  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    if (record.schemaVersion > RECORD_SCHEMA_VERSION) {
      throw new SchemaVersionError(record.schemaVersion, RECORD_SCHEMA_VERSION, record.id)
    }
    const stored = this.messages.get(record.id)
    if (expectedRev === undefined) {
      if (stored) throw new ConflictError(record.id, `Message ${record.id} already exists.`)
    } else if (!stored || stored.rev !== expectedRev) {
      throw new ConflictError(record.id, `Message ${record.id} changed before the write landed.`)
    }
    this.messages.set(record.id, { value: clone(record), rev: this.nextRevision(record.id) })
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    const result: MessageRecord[] = []
    for (const entry of this.messages.values()) {
      if (entry.value.session === sessionId) result.push(clone(entry.value))
    }
    return result.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  async listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]> {
    const result: MessageRecord[] = []
    for (const entry of this.messages.values()) {
      if (!matchesMessage(entry.value, filter)) continue
      result.push(clone(entry.value))
    }
    return result.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    for (const entry of this.messages.values()) {
      if (entry.value.requests.some((r) => r.id === requestId)) return clone(entry.value)
    }
    return undefined
  }

  async putApprovalToken(token: ApprovalToken): Promise<void> {
    this.tokens.set(tokenKey(token.repo, Boolean(token.pending)), clone(token))
  }

  async getApprovalToken(repo: string, pending = false): Promise<ApprovalToken | undefined> {
    const found = this.tokens.get(tokenKey(repo, pending))
    return found ? clone(found) : undefined
  }

  async deleteApprovalToken(repo: string, pending = false): Promise<void> {
    this.tokens.delete(tokenKey(repo, pending))
  }

  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    this.commits.set(ledgerKey(entry.repo, entry.sha), clone(entry))
  }

  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    return this.commits.has(ledgerKey(repo, sha))
  }

  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    for (const entry of this.commits.values()) {
      if (entry.repo === repo && entry.tree === tree) return true
    }
    return false
  }

  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    for (const entry of this.commits.values()) {
      if (entry.tree === tree) return true
    }
    return false
  }

  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    const out: CommitLedgerEntry[] = []
    for (const entry of this.commits.values()) {
      if (entry.repo === repo) out.push(clone(entry))
    }
    return out.sort((a, b) => (a.approvedAt < b.approvedAt ? -1 : a.approvedAt > b.approvedAt ? 1 : 0))
  }

  /**
   * The next revision of a document.
   *
   * The shape mirrors a CouchDB `_rev` (a counter and a hash of the id) so the in-memory
   * store and the CouchDB store behave the same way in a test.
   */
  private nextRevision(id: string): string {
    this.revisionCounter += 1
    return `${this.revisionCounter}-${createHash("sha256").update(id).digest("hex").slice(0, 32)}`
  }

  /**
   * Record one change of a work database - the entry the change feed hands out.
   *
   * The in-memory board keeps the log the way CouchDB keeps its by-sequence index: every
   * write is one entry with a sequence, and a deletion is an entry with a tombstone.
   */
  private recordChange(db: ChangeDb, id: string, rev: string, doc: unknown, deleted = false): void {
    this.changeCounter += 1
    const entry: ChangeEntry = {
      id,
      seq: String(this.changeCounter),
      rev,
      deleted,
      ...(deleted ? {} : { doc }),
    }
    const log = this.changeLog.get(db)
    if (log) log.push(entry)
    else this.changeLog.set(db, [entry])
  }

  async putTask(task: Task): Promise<Task> {
    assertWorkSchema(task, task.id)
    const rev = this.nextRevision(task.id)
    this.tasks.set(task.id, { value: clone(task), rev })
    this.recordChange("tasks", task.id, rev, clone(task))
    return clone(task)
  }

  async getTask(id: string): Promise<StoredDoc<Task> | undefined> {
    const found = this.tasks.get(id)
    if (!found) return undefined
    assertWorkSchema(found.value, id)
    return { value: clone(found.value), rev: found.rev }
  }

  async listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]> {
    const out: StoredDoc<Task>[] = []
    for (const entry of this.tasks.values()) {
      if (!matchesTask(entry.value, filter)) continue
      out.push({ value: clone(entry.value), rev: entry.rev })
    }
    return out.sort((a, b) =>
      a.value.createdAt < b.value.createdAt ? -1 : a.value.createdAt > b.value.createdAt ? 1 : 0,
    )
  }

  async listTaskIds(): Promise<string[]> {
    return [...this.tasks.keys()]
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(task, task.id)
    const stored = this.tasks.get(task.id)
    if (expectedRev === undefined) {
      if (stored) throw new ConflictError(task.id, `Task ${task.id} already exists.`)
    } else if (!stored || stored.rev !== expectedRev) {
      throw new ConflictError(task.id, `Task ${task.id} changed before the write landed.`)
    }
    const rev = this.nextRevision(task.id)
    this.tasks.set(task.id, { value: clone(task), rev })
    this.recordChange("tasks", task.id, rev, clone(task))
  }

  async putIncident(incident: Incident): Promise<Incident> {
    assertWorkSchema(incident, incident.id)
    const rev = this.nextRevision(incident.id)
    this.incidents.set(incident.id, { value: clone(incident), rev })
    this.recordChange("incidents", incident.id, rev, clone(incident))
    return clone(incident)
  }

  async getIncident(id: string): Promise<StoredDoc<Incident> | undefined> {
    const found = this.incidents.get(id)
    if (!found) return undefined
    assertWorkSchema(found.value, id)
    return { value: clone(found.value), rev: found.rev }
  }

  async listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]> {
    const out: StoredDoc<Incident>[] = []
    for (const entry of this.incidents.values()) {
      if (!matchesIncident(entry.value, filter)) continue
      out.push({ value: clone(entry.value), rev: entry.rev })
    }
    return out.sort((a, b) =>
      a.value.createdAt < b.value.createdAt ? -1 : a.value.createdAt > b.value.createdAt ? 1 : 0,
    )
  }

  async putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(incident, incident.id)
    const stored = this.incidents.get(incident.id)
    if (expectedRev === undefined) {
      if (stored) throw new ConflictError(incident.id, `Incident ${incident.id} already exists.`)
    } else if (!stored || stored.rev !== expectedRev) {
      throw new ConflictError(incident.id, `Incident ${incident.id} changed before the write landed.`)
    }
    const rev = this.nextRevision(incident.id)
    this.incidents.set(incident.id, { value: clone(incident), rev })
    this.recordChange("incidents", incident.id, rev, clone(incident))
  }

  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    assertMemorySchema(memory, memory.id)
    if (this.memories.has(memory.id)) {
      throw new ConflictError(memory.id, `Memory ${memory.id} already exists - a memory is superseded by a new one, never overwritten.`)
    }
    const rev = this.nextRevision(memory.id)
    this.memories.set(memory.id, { value: clone(memory), rev })
    this.recordChange("memories", memory.id, rev, clone(memory))
    return { value: clone(memory), rev }
  }

  async getMemory(id: string): Promise<StoredDoc<Memory> | undefined> {
    const found = this.memories.get(id)
    if (!found) return undefined
    assertMemorySchema(found.value, id)
    return { value: clone(found.value), rev: found.rev }
  }

  async listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    const out: StoredDoc<Memory>[] = []
    for (const entry of this.memories.values()) {
      const memory = entry.value
      if (filter?.tags?.length && !filter.tags.every((tag) => memory.tags.includes(tag))) continue
      if (filter?.kind && memory.kind !== filter.kind) continue
      if (filter?.since && memory.date < filter.since) continue
      if (filter?.until && memory.date > filter.until) continue
      if (filter?.supersedes && !(memory.supersedes ?? []).includes(filter.supersedes)) continue
      out.push({ value: clone(memory), rev: entry.rev })
    }
    // The order is the date of the memory and then its id: the order has to be the same in
    // every store, and a millisecond is too coarse to order two memories written at once.
    return out.sort((a, b) => {
      if (a.value.date !== b.value.date) return a.value.date < b.value.date ? -1 : 1
      return a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0
    })
  }

  async putWorkerStatus(worker: WorkerStatus): Promise<WorkerStatus> {
    assertWorkerStatusSchema(worker, worker.id)
    const saved = clone(worker)
    const rev = this.nextRevision(saved.id)
    this.workers.set(saved.id, { value: saved, rev })
    this.recordChange("workers", saved.id, rev, saved)
    return clone(saved)
  }

  async getWorkerStatus(id: string): Promise<StoredDoc<WorkerStatus> | undefined> {
    const found = this.workers.get(id)
    if (!found) return undefined
    assertWorkerStatusSchema(found.value, id)
    return { value: clone(found.value), rev: found.rev }
  }

  async listWorkerStatuses(): Promise<StoredDoc<WorkerStatus>[]> {
    const out: StoredDoc<WorkerStatus>[] = []
    for (const entry of this.workers.values()) {
      assertWorkerStatusSchema(entry.value, entry.value.id)
      out.push({ value: clone(entry.value), rev: entry.rev })
    }
    return out.sort((a, b) => (a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0))
  }

  /**
   * The changes of one work database since a cursor - the feed of the in-memory board.
   *
   * The feed answers with the entries of the change log that came after the cursor, the
   * tombstones of the deleted documents among them, and the cursor of the next call.
   */
  async changesSince(db: ChangeDb, since: string | undefined): Promise<ChangeFeed> {
    const log = this.changeLog.get(db) ?? []
    const from = since && since.trim() ? Number(since) : 0
    const results = log
      .filter((entry) => Number(entry.seq) > from)
      .map((entry) => ({
        id: entry.id,
        seq: entry.seq,
        ...(entry.rev ? { rev: entry.rev } : {}),
        deleted: entry.deleted,
        ...(entry.doc === undefined ? {} : { doc: entry.doc }),
      }))
    const cursor = log.length > 0 ? log[log.length - 1]!.seq : (since?.trim() || "0")
    return { cursor, results }
  }

  /**
   * Remove a work document the way a deliberate act on the remote server removes it.
   *
   * The store interface has no delete operation for the work databases (offline-mode.md
   * §10.8): a document vanishes only through a deliberate act on the remote server. The in-memory
   * board offers that act, so the change feed and the tombstone it carries can be
   * exercised - the deletion is the one change a full pull cannot show.
   */
  deleteDocument(db: ChangeDb, id: string): void {
    const stored =
      db === "tasks"
        ? this.tasks.get(id)
        : db === "incidents"
          ? this.incidents.get(id)
          : db === "memories"
            ? this.memories.get(id)
            : this.workers.get(id)
    if (!stored) return
    if (db === "tasks") this.tasks.delete(id)
    else if (db === "incidents") this.incidents.delete(id)
    else if (db === "memories") this.memories.delete(id)
    else this.workers.delete(id)
    // The deletion is a change of its own, with a revision of its own - as on the remote server.
    this.recordChange(db, id, this.nextRevision(id), undefined, true)
  }
}
