import type { MessageRecord } from "../core/model.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import type { WorkerStatus } from "../core/worker-status.js"
import {
  StoreUnavailableError,
  type ApprovalToken,
  type ChangeDb,
  type ChangeFeed,
  type CommitLedgerEntry,
  type IncidentFilter,
  type MessageFilter,
  type Store,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"
import { CachedStoreBase, type CachedStoreOptions } from "./offline/cached-base.js"
import { outageCauseFromError } from "./offline/outage-marker.js"
import { OfflineSync, type SyncReport } from "./offline/sync.js"
import { tryAcquireSyncLock } from "./offline/sync-lock.js"
import { matchesIncident, matchesMemory, matchesTask } from "./offline/filters.js"

export type CachedRemoteStoreOptions = CachedStoreOptions

/** Backoff before background auto-sync retries after a failed or incomplete attempt. */
const AUTO_SYNC_COOLDOWN_MS = 30_000

/**
 * The store of the remote server with a durable offline cache for shared work items
 * (`tasks`, `incidents`, `memories`; offline-mode.md D1).
 *
 * Workstation-local records (request contracts, commit approval tokens, and the commit ledger)
 * live in the local SQLite leg of `SplitStore` rather than in this offline cache; calling those
 * methods directly on `CachedRemoteStore` passes straight through to the remote service.
 */
export class CachedRemoteStore extends CachedStoreBase implements Store {
  private readonly syncEngine: OfflineSync
  private autoSyncInFlight: Promise<SyncReport | undefined> | undefined
  private autoSyncCooldownUntil = 0

  constructor(options: CachedRemoteStoreOptions) {
    super(options)
    this.syncEngine = new OfflineSync({
      remote: this.remote,
      cache: this.cache,
      sessionId: this.sessionId,
      now: this.now,
      markOffline: async (cause) => {
        await this.confirmAndMarkOffline(cause)
      },
      releaseOffline: () => this.releaseOffline(),
    })
  }

  async init(): Promise<void> {
    try {
      await this.remote.init()
      this.recordBoardAnswered(true)
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err
      await this.confirmAndMarkOffline(outageCauseFromError(err, "init"))
    }
  }

  // --- Request contract records & approvals (pass-through; owned by local SQLite in SplitStore) ---

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    return await this.remote.putMessage(record)
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    return await this.remote.getMessage(id)
  }

  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    await this.remote.putMessageIfMatch(record, expectedRev)
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    return await this.remote.listMessagesBySession(sessionId)
  }

  async listAllMessages(filter?: MessageFilter): Promise<MessageRecord[]> {
    return await this.remote.listAllMessages(filter)
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    return await this.remote.findMessageByRequestId(requestId)
  }

  async putApprovalToken(token: ApprovalToken): Promise<void> {
    await this.remote.putApprovalToken(token)
  }

  async getApprovalToken(repo: string, pending?: boolean): Promise<ApprovalToken | undefined> {
    return await this.remote.getApprovalToken(repo, pending)
  }

  async deleteApprovalToken(repo: string, pending?: boolean): Promise<void> {
    await this.remote.deleteApprovalToken(repo, pending)
  }

  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    await this.remote.recordApprovedCommit(entry)
  }

  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    return await this.remote.isCommitApproved(repo, sha)
  }

  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    return await this.remote.isTreeApproved(repo, tree)
  }

  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    return await this.remote.isTreeApprovedAnywhere(tree)
  }

  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    return await this.remote.listApprovedCommits(repo)
  }

  // --- Tasks & incidents (cached + outbox) ---

  async putTask(task: Task): Promise<Task> {
    const saved = await this.write("tasks", task.id, "put", "new", task, () => this.remote.putTask(task))
    return saved ?? task
  }

  async getTask(id: string): Promise<StoredDoc<Task> | undefined> {
    return await this.read("tasks", id, () => this.remote.getTask(id))
  }

  async listTasks(filter?: TaskFilter): Promise<StoredDoc<Task>[]> {
    const res = await this.call(() => this.remote.listTasks(filter))
    if (!res.ok) return this.cache.readDocs<Task>("tasks", (task) => matchesTask(task, filter))
    this.snapshot.mergeDocs("tasks", new Map(res.value.map((doc) => [doc.value.id, doc] as const)))
    return this.cache.overlayDocs("tasks", res.value, (task) => matchesTask(task, filter))
  }

  async listTaskIds(): Promise<string[]> {
    const res = await this.call(() => this.remote.listTaskIds())
    if (!res.ok) return this.cache.readDocs<Task>("tasks", () => true).map((doc) => doc.value.id)
    const ids = new Set(res.value)
    for (const entry of this.cache.outbox.list({ dbs: ["tasks"] })) {
      if (entry.state === "pending") ids.add(entry.recordId)
    }
    return [...ids]
  }

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    await this.write("tasks", task.id, "put-if-match", expectedRev ?? "new", task, () =>
      this.remote.putTaskIfMatch(task, expectedRev),
    )
  }

  async putTaskIfOnline(task: Task, expectedRev: string | undefined): Promise<boolean> {
    return (await this.writeOnline("tasks", task.id, () => this.remote.putTaskIfMatch(task, expectedRev))).ok
  }

  async putIncident(incident: Incident): Promise<Incident> {
    const saved = await this.write("incidents", incident.id, "put", "new", incident, () =>
      this.remote.putIncident(incident),
    )
    return saved ?? incident
  }

  async getIncident(id: string): Promise<StoredDoc<Incident> | undefined> {
    return await this.read("incidents", id, () => this.remote.getIncident(id))
  }

  async listIncidents(filter?: IncidentFilter): Promise<StoredDoc<Incident>[]> {
    const res = await this.call(() => this.remote.listIncidents(filter))
    if (!res.ok) {
      return this.cache.readDocs<Incident>("incidents", (incident) => matchesIncident(incident, filter))
    }
    this.snapshot.mergeDocs("incidents", new Map(res.value.map((doc) => [doc.value.id, doc] as const)))
    return this.cache.overlayDocs("incidents", res.value, (incident) => matchesIncident(incident, filter))
  }

  async putIncidentIfMatch(incident: Incident, expectedRev: string | undefined): Promise<void> {
    await this.write("incidents", incident.id, "put-if-match", expectedRev ?? "new", incident, () =>
      this.remote.putIncidentIfMatch(incident, expectedRev),
    )
  }

  // --- Memories (cached + outbox) ---

  async putMemory(memory: Memory): Promise<StoredDoc<Memory>> {
    const saved = await this.write("memories", memory.id, "put-memory", "new", memory, () =>
      this.remote.putMemory(memory),
    )
    return saved ?? { value: memory }
  }

  async getMemory(id: string): Promise<StoredDoc<Memory> | undefined> {
    return await this.read("memories", id, () => this.remote.getMemory(id))
  }

  async listMemories(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    const res = await this.call(() => this.remote.listMemories(filter))
    if (!res.ok) {
      return this.cache.readDocs<Memory>("memories", (memory) => matchesMemory(memory, filter))
    }
    this.snapshot.mergeDocs("memories", new Map(res.value.map((doc) => [doc.value.id, doc] as const)))
    return this.cache.overlayDocs("memories", res.value, (memory) => matchesMemory(memory, filter))
  }

  // --- External worker status heartbeats (ephemeral overwrite; snapshot-cached for offline reads) ---

  async putWorkerStatus(worker: WorkerStatus): Promise<WorkerStatus> {
    const saved = await this.remote.putWorkerStatus(worker)
    this.snapshot.putDoc("workers", saved.id, saved)
    return saved
  }

  async getWorkerStatus(id: string): Promise<StoredDoc<WorkerStatus> | undefined> {
    const res = await this.call(() => this.remote.getWorkerStatus(id))
    if (!res.ok) {
      const cached = this.snapshot.readDoc<WorkerStatus>("workers", id)
      return cached ? { value: cached.value, ...(cached.rev ? { rev: cached.rev } : {}) } : undefined
    }
    if (res.value) this.snapshot.putDoc("workers", id, res.value.value, res.value.rev)
    else this.snapshot.removeDoc("workers", id)
    return res.value
  }

  async listWorkerStatuses(): Promise<StoredDoc<WorkerStatus>[]> {
    const res = await this.call(() => this.remote.listWorkerStatuses())
    if (!res.ok) {
      const cached = this.snapshot.readDocs<WorkerStatus>("workers")
      return [...cached.values()]
        .map((doc) => ({ value: doc.value, ...(doc.rev ? { rev: doc.rev } : {}) }))
        .sort((a, b) => (a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0))
    }
    this.snapshot.replaceDocs(
      "workers",
      new Map(res.value.map((doc) => [doc.value.id, doc] as const)),
      this.now().toISOString(),
    )
    return res.value
  }

  // --- The change feed ---

  /** The changes of one work database since a cursor - the feed of the remote server. */
  async changesSince(db: ChangeDb, since: string | undefined): Promise<ChangeFeed> {
    return await this.remote.changesSince(db, since)
  }

  // --- Sync ---

  /** Trigger a single-flight background replay whenever the remote server answers with pending writes queued. */
  protected override onBoardAnswered(): void {
    if (
      !this.autoSyncEnabled ||
      this.autoSyncInFlight ||
      this.now().getTime() < this.autoSyncCooldownUntil ||
      !this.hasPendingWrites()
    ) {
      return
    }
    void this.tryAutoSync()
  }

  /** Best-effort automatic outbox drain on reconnect (single-flight + lockfile-guarded). */
  async tryAutoSync(): Promise<SyncReport | undefined> {
    if (this.autoSyncInFlight) return await this.autoSyncInFlight
    if (!this.hasPendingWrites()) return undefined
    const run = (async (): Promise<SyncReport | undefined> => {
      const release = tryAcquireSyncLock(this.layout.snapshotDir, this.now)
      if (!release) return undefined
      try {
        const report = await this.syncEngine.sync({ replayOnly: true })
        this.autoSyncCooldownUntil =
          report.pending > 0 ? this.now().getTime() + AUTO_SYNC_COOLDOWN_MS : 0
        return report
      } catch {
        this.autoSyncCooldownUntil = this.now().getTime() + AUTO_SYNC_COOLDOWN_MS
        return undefined
      } finally {
        release()
      }
    })()
    this.autoSyncInFlight = run
    try {
      return await run
    } finally {
      if (this.autoSyncInFlight === run) this.autoSyncInFlight = undefined
    }
  }

  /** Replay the outbox and refresh the shared work-item snapshot. */
  async sync(options: { dryRun?: boolean; replayOnly?: boolean } = {}): Promise<SyncReport> {
    if (this.autoSyncInFlight) await this.autoSyncInFlight
    return await this.syncEngine.sync(options)
  }

  /** Resolve a parked conflict - in favour of the remote server or the local client. */
  async resolveConflict(
    key: string,
    keep: "remote" | "local" | "board" | "client",
  ): Promise<{ ok: boolean; message: string }> {
    return await this.syncEngine.resolveConflict(key, keep)
  }

  /** The parked conflicts waiting for a decision. */
  listConflicts() {
    return this.syncEngine.listConflicts()
  }
}
