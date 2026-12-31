import type { MessageRecord } from "../core/model.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import type { WorkerStatus } from "../core/worker-status.js"
import { CachedRemoteStore } from "./cached-remote.js"
import { migrateLegacyLocalState } from "./offline/legacy-migration.js"
import {
  ConflictError,
  UnknownOpError,
  type ApprovalToken,
  type ChangeDb,
  type ChangeFeed,
  type CommitLedgerEntry,
  type IncidentFilter,
  type MessageFilter,
  type Store,
  type StoreHealth,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"

/** Inputs for building a split workstation store. */
export interface SplitStoreOptions {
  /**
   * Local SQLite store (or lazy factory) that owns session-local records:
   * request contracts, commit approval tokens, and the commit ledger.
   */
  readonly local: Store | (() => Store)
  /** Optional display path for the local store before lazy initialization. */
  readonly localEndpoint?: string
  /** Shared board store (remote HTTP or cached remote) that owns tasks, incidents, and memories. */
  readonly shared: Store
}

/**
 * Split workstation store: local SQLite for session state, remote board for shared work items.
 *
 * Request contracts, commit approval tokens, and the commit approval ledger are strictly
 * workstation-local — git hooks and IDE adapters read and write them on this machine alone,
 * and no remote server process consumes them. Keeping them in the local WAL SQLite database
 * insulates `read_request`, `validate_request`, `pre-commit`, `post-commit`, `pre-push`, and
 * `rattorney land` from board/tunnel outages while tasks, incidents, and memories stay shared
 * across machines on the remote server (SRQ-RAT-128, SRQ-RAT-130, SRQ-RAT-132, SRQ-RAT-162).
 */
export class SplitStore implements Store {
  readonly shared: Store
  readonly endpoint: string | undefined

  private localInstance: Store | undefined
  private readonly localFactory: (() => Store) | undefined
  private readonly localEndpointHint: string | undefined
  private migrationPromise: Promise<void> | undefined

  constructor(options: SplitStoreOptions) {
    this.shared = options.shared
    if (typeof options.local === "function") {
      this.localFactory = options.local
      this.localEndpointHint = options.localEndpoint
    } else {
      this.localInstance = options.local
      this.localEndpointHint = options.localEndpoint ?? options.local.endpoint
    }
    this.endpoint = options.shared.endpoint ?? this.localEndpointHint
  }

  /** Lazily open and return the local SQLite store. */
  get local(): Store {
    if (!this.localInstance) {
      this.localInstance = this.localFactory!()
    }
    return this.localInstance
  }

  /** Whether the shared board store is currently answering from its offline cache. */
  get degraded(): boolean {
    return (this.shared as { degraded?: boolean }).degraded === true
  }

  /** ISO-8601 start time of the active shared board outage, or undefined when online. */
  get offlineSince(): string | undefined {
    return (this.shared as { offlineSince?: string }).offlineSince
  }

  /** Run the one-time idempotent migration from legacy offline cache ledger/requests into SQLite. */
  private ensureMigrated(): Promise<void> {
    if (this.migrationPromise) return this.migrationPromise
    const shared = this.shared
    if (!(shared instanceof CachedRemoteStore)) {
      this.migrationPromise = Promise.resolve()
      return this.migrationPromise
    }
    this.migrationPromise = migrateLegacyLocalState({
      local: this.local,
      snapshot: shared.snapshot,
      cacheRoot: shared.layout.root,
      snapshotDir: shared.layout.snapshotDir,
    })
    return this.migrationPromise
  }

  async init(): Promise<void> {
    await this.local.init()
    await this.ensureMigrated()
    await this.shared.init()
  }

  async health(): Promise<StoreHealth> {
    const sharedHealth = await this.shared.health()
    const localEndpoint = this.localInstance?.endpoint ?? this.localEndpointHint
    return {
      ...sharedHealth,
      local: {
        ok: true,
        backend: "sqlite",
        ...(localEndpoint ? { endpoint: localEndpoint } : {}),
      },
    }
  }

  // --- Request contract records (always local SQLite) ---

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    await this.ensureMigrated()
    return await this.local.putMessage(record)
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    await this.ensureMigrated()
    return await this.local.getMessage(id)
  }

  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    await this.ensureMigrated()
    await this.local.putMessageIfMatch(record, expectedRev)
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    await this.ensureMigrated()
    return await this.local.listMessagesBySession(sessionId)
  }

  async listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]> {
    await this.ensureMigrated()
    return await this.local.listAllMessages(filter)
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    await this.ensureMigrated()
    return await this.local.findMessageByRequestId(requestId)
  }

  // --- Commit approval tokens & ledger (always local SQLite) ---

  async putApprovalToken(token: ApprovalToken): Promise<void> {
    await this.ensureMigrated()
    await this.local.putApprovalToken(token)
  }

  async getApprovalToken(repo: string, pending?: boolean): Promise<ApprovalToken | undefined> {
    await this.ensureMigrated()
    return await this.local.getApprovalToken(repo, pending)
  }

  async deleteApprovalToken(repo: string, pending?: boolean): Promise<void> {
    await this.ensureMigrated()
    await this.local.deleteApprovalToken(repo, pending)
  }

  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    await this.ensureMigrated()
    await this.local.recordApprovedCommit(entry)
  }

  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    await this.ensureMigrated()
    return await this.local.isCommitApproved(repo, sha)
  }

  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    await this.ensureMigrated()
    return await this.local.isTreeApproved(repo, tree)
  }

  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    await this.ensureMigrated()
    return await this.local.isTreeApprovedAnywhere(tree)
  }

  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    await this.ensureMigrated()
    return await this.local.listApprovedCommits(repo)
  }

  // --- Tasks, incidents, memories (shared board) ---

  async putTask(task: Task): Promise<Task> {
    return await this.shared.putTask(task)
  }

  async getTask(id: string): Promise<StoredDoc<Task> | undefined> {
    return await this.shared.getTask(id)
  }

  async listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]> {
    return await this.shared.listTasks(filter)
  }

  async listTaskIds(): Promise<string[]> {
    return this.shared.listTaskIds
      ? await this.shared.listTaskIds()
      : (await this.shared.listTasks()).map((doc) => doc.value.id)
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    await this.shared.putTaskIfMatch(task, expectedRev)
  }

  async putTaskIfOnline(task: Task, expectedRev: string | undefined): Promise<boolean> {
    if (this.shared.putTaskIfOnline) return await this.shared.putTaskIfOnline(task, expectedRev)
    await this.shared.putTaskIfMatch(task, expectedRev)
    return true
  }

  async putTasksIfMatch(
    entries: ReadonlyArray<{ readonly task: Task; readonly expectedRev: string | undefined }>,
  ): Promise<
    Array<{ readonly id: string; readonly ok: boolean; readonly conflict?: boolean; readonly detail?: string }>
  > {
    if (this.shared.putTasksIfMatch) {
      return await this.shared.putTasksIfMatch(entries)
    }
    const results: Array<{
      readonly id: string
      readonly ok: boolean
      readonly conflict?: boolean
      readonly detail?: string
    }> = []
    for (const entry of entries) {
      try {
        await this.shared.putTaskIfMatch(entry.task, entry.expectedRev)
        results.push({ id: entry.task.id, ok: true })
      } catch (err) {
        if (err instanceof ConflictError) {
          results.push({ id: entry.task.id, ok: false, conflict: true, detail: err.message })
        } else {
          throw err
        }
      }
    }
    return results
  }

  async putIncident(incident: Incident): Promise<Incident> {
    return await this.shared.putIncident(incident)
  }

  async getIncident(id: string): Promise<StoredDoc<Incident> | undefined> {
    return await this.shared.getIncident(id)
  }

  async listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]> {
    return await this.shared.listIncidents(filter)
  }

  async putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void> {
    await this.shared.putIncidentIfMatch(incident, expectedRev)
  }

  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    return await this.shared.putMemory(memory)
  }

  async getMemory(id: string): Promise<StoredDoc<Memory> | undefined> {
    return await this.shared.getMemory(id)
  }

  async listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    return await this.shared.listMemories(filter)
  }

  async putWorkerStatus(worker: WorkerStatus): Promise<WorkerStatus> {
    return await this.shared.putWorkerStatus(worker)
  }

  async getWorkerStatus(id: string): Promise<StoredDoc<WorkerStatus> | undefined> {
    return await this.shared.getWorkerStatus(id)
  }

  async listWorkerStatuses(): Promise<StoredDoc<WorkerStatus>[]> {
    return await this.shared.listWorkerStatuses()
  }

  // --- The change feed (the shared board holds the work databases) ---

  /**
   * The changes of one work database since a cursor.
   *
   * The feed belongs to the shared leg: the work databases live on the remote server, and the
   * local leg knows nothing of them.
   */
  async changesSince(db: ChangeDb, since: string | undefined): Promise<ChangeFeed> {
    if (!this.shared.changesSince) {
      throw new UnknownOpError(
        "changesSince",
        "The shared store does not know the change feed - the client falls back to the full pull.",
      )
    }
    return await this.shared.changesSince(db, since)
  }
}

/** Return the underlying `CachedRemoteStore` when `store` itself or its shared leg uses one. */
export function unwrapCachedRemoteStore(store: Store): CachedRemoteStore | undefined {
  if (store instanceof CachedRemoteStore) return store
  if (store instanceof SplitStore && store.shared instanceof CachedRemoteStore) {
    return store.shared
  }
  return undefined
}
