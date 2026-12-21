import { createHash } from "node:crypto"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../core/model.js"
import type { MessageState } from "../core/states.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import { ledgerKey, tokenKey } from "./document-keys.js"
import {
  ConflictError,
  SchemaVersionError,
  assertMemorySchema,
  assertWorkSchema,
  type ApprovalToken,
  type CommitLedgerEntry,
  type IncidentFilter,
  type Store,
  type StoreHealth,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"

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
  private revisionCounter = 0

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

  async listAllMessages(filter?: { state?: MessageState; repo?: string; repoCommon?: string }): Promise<MessageRecord[]> {
    const result: MessageRecord[] = []
    for (const entry of this.messages.values()) {
      const msg = entry.value
      if (filter?.state && msg.state !== filter.state) continue
      if (filter?.repo && msg.repo !== filter.repo) continue
      if (filter?.repoCommon && msg.repoCommon !== filter.repoCommon) continue
      result.push(clone(msg))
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

  async putTask(task: Task): Promise<Task> {
    assertWorkSchema(task, task.id)
    this.tasks.set(task.id, { value: clone(task), rev: this.nextRevision(task.id) })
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
      const task = entry.value
      if (filter?.project && task.project !== filter.project) continue
      if (filter?.chain && task.chain !== filter.chain) continue
      if (filter?.status && task.status !== filter.status) continue
      if (filter?.statuses !== undefined && !filter.statuses.includes(task.status)) continue
      if (filter?.ids !== undefined && !filter.ids.includes(task.id)) continue
      out.push({ value: clone(task), rev: entry.rev })
    }
    return out.sort((a, b) =>
      a.value.createdAt < b.value.createdAt ? -1 : a.value.createdAt > b.value.createdAt ? 1 : 0,
    )
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    assertWorkSchema(task, task.id)
    const stored = this.tasks.get(task.id)
    if (expectedRev === undefined) {
      if (stored) throw new ConflictError(task.id, `Task ${task.id} already exists.`)
    } else if (!stored || stored.rev !== expectedRev) {
      throw new ConflictError(task.id, `Task ${task.id} changed before the write landed.`)
    }
    this.tasks.set(task.id, { value: clone(task), rev: this.nextRevision(task.id) })
  }

  async putIncident(incident: Incident): Promise<Incident> {
    assertWorkSchema(incident, incident.id)
    this.incidents.set(incident.id, { value: clone(incident), rev: this.nextRevision(incident.id) })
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
      const incident = entry.value
      if (filter?.project && incident.project !== filter.project) continue
      if (filter?.status && incident.status !== filter.status) continue
      out.push({ value: clone(incident), rev: entry.rev })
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
    this.incidents.set(incident.id, { value: clone(incident), rev: this.nextRevision(incident.id) })
  }

  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    assertMemorySchema(memory, memory.id)
    if (this.memories.has(memory.id)) {
      throw new ConflictError(memory.id, `Memory ${memory.id} already exists - a memory is superseded by a new one, never overwritten.`)
    }
    const rev = this.nextRevision(memory.id)
    this.memories.set(memory.id, { value: clone(memory), rev })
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
}
