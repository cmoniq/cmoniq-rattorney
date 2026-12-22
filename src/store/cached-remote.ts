import type { MessageRecord } from "../core/model.js"
import type { MessageState } from "../core/states.js"
import type { Incident, Task } from "../core/work-model.js"
import type { Memory, MemoryFilter } from "../core/memory-model.js"
import {
  StoreUnavailableError,
  type ApprovalToken,
  type CommitLedgerEntry,
  type IncidentFilter,
  type QueuedApproval,
  type Store,
  type StoredDoc,
  type TaskFilter,
} from "./types.js"
import type { RemoteHttpStore } from "./remote.js"
import { CachedStoreBase, type CachedStoreOptions } from "./offline/cached-base.js"
import type { OfflineCache } from "./offline/cache.js"
import { canonicalPath, fingerprint } from "./offline/paths.js"
import { queuedApprovals } from "./offline/queued-approvals.js"
import { OfflineSync, type SyncReport } from "./offline/sync.js"
import { tryAcquireSyncLock } from "./offline/sync-lock.js"
import { matchesIncident, matchesMemory, matchesMessage, matchesTask } from "./offline/filters.js"

export type CachedRemoteStoreOptions = CachedStoreOptions

/**
 * The store of the board with a durable cache in front of it (offline-mode.md D1).
 *
 * The five databases of the board answer through the cache: the request records, the
 * approvals and the ledger, the tasks, the incidents and the memories. The mechanics of the
 * cache - the latch, the snapshot, the outbox - live in the base class; this class is the
 * shape of the records and what happens to them when the board is unreachable.
 */
/** Backoff before background auto-sync retries after a failed or incomplete attempt. */
const AUTO_SYNC_COOLDOWN_MS = 30_000

export class CachedRemoteStore extends CachedStoreBase implements Store {
  private readonly syncEngine: OfflineSync
  private autoSyncInFlight: Promise<SyncReport | undefined> | undefined
  private autoSyncCooldownUntil = 0

  constructor(options: CachedRemoteStoreOptions) {
    super(options)
    this.syncEngine = new OfflineSync({
      remote: this.remote,
      cache: this.cache,
      listCaches: () => this.listAllCaches(),
      sessionId: this.sessionId,
      now: this.now,
      markOffline: () => this.markOffline(),
      releaseOffline: () => this.releaseOffline(),
    })
  }

  async init(): Promise<void> {
    try {
      await this.remote.init()
      this.onBoardAnswered()
    } catch (err) {
      // The cache needs no databases of its own: an unreachable board is not a reason to
      // keep the session from starting.
      if (!(err instanceof StoreUnavailableError)) throw err
      this.markOffline()
    }
  }

  // --- Request contract records ---

  async putMessage(record: MessageRecord): Promise<MessageRecord> {
    const saved = await this.write("requests", record.id, "put", "new", record, () =>
      this.remote.putMessage(record),
    )
    return saved ?? record
  }

  async getMessage(id: string): Promise<StoredDoc<MessageRecord> | undefined> {
    return await this.read("requests", id, () => this.remote.getMessage(id))
  }

  async putMessageIfMatch(record: MessageRecord, expectedRev: string | undefined): Promise<void> {
    await this.write("requests", record.id, "put-if-match", expectedRev ?? "new", record, () =>
      this.remote.putMessageIfMatch(record, expectedRev),
    )
  }

  async listMessagesBySession(sessionId: string): Promise<MessageRecord[]> {
    const res = await this.call(() => this.remote.listMessagesBySession(sessionId))
    if (!res.ok) return this.cache.readMessages((record) => record.session === sessionId)
    this.cache.rememberMessages(res.value)
    return this.cache.overlayMessages(res.value, (record) => record.session === sessionId)
  }

  async listAllMessages(filter?: {
    state?: MessageState
    repo?: string
    repoCommon?: string
  }): Promise<MessageRecord[]> {
    const res = await this.call(() => this.remote.listAllMessages(filter))
    if (!res.ok) return this.cache.readMessages((record) => matchesMessage(record, filter))
    this.cache.rememberMessages(res.value)
    return this.cache.overlayMessages(res.value, (record) => matchesMessage(record, filter))
  }

  async findMessageByRequestId(requestId: string): Promise<MessageRecord | undefined> {
    const res = await this.call(() => this.remote.findMessageByRequestId(requestId))
    if (res.ok) {
      if (res.value) this.snapshot.putDoc("requests", res.value.id, res.value)
      return this.cache.overlayMessages(
        res.value ? [res.value] : [],
        (record) => record.requests?.some((request) => request.id === requestId) === true,
      )[0]
    }
    const records = this.cache.readMessages(() => true)
    return records.find((record) => record.requests?.some((request) => request.id === requestId))
  }

  // --- Commit approval tokens & ledger ---

  /**
   * Resolve the checkout cache that owns an approval token.
   *
   * `token.repo` is the worktree's canonical git directory (`gitDir(cwd)`), whose
   * fingerprint is that worktree's checkout key. Routing tokens by `repo` guarantees the
   * OpenCode plugin and git hooks always use the worktree's locker unless a test pinned
   * `checkoutKey`.
   */
  private tokenCache(repo: string): OfflineCache {
    if (this.isCheckoutPinned) return this.cache
    return this.cacheForKey(fingerprint(canonicalPath(repo)))
  }

  async putApprovalToken(token: ApprovalToken): Promise<void> {
    const res = await this.call(() => this.remote.putApprovalToken(token))
    if (res.ok) return
    // The board's live approval is never written by the offline flow (§10.5): the approval
    // lives in the cache until the sync hands it to the board.
    this.tokenCache(token.repo).writeToken(token)
  }

  async getApprovalToken(repo: string, pending?: boolean): Promise<ApprovalToken | undefined> {
    const res = await this.call(() => this.remote.getApprovalToken(repo, pending))
    if (res.ok) return res.value
    const approvalToken = this.tokenCache(repo).readToken(repo, pending === true)
    if (!approvalToken) {
      throw new StoreUnavailableError(
        `The board ${this.endpoint} is unreachable and the offline cache holds no ${
          pending ? "pending " : ""
        }approval for ${repo}.`,
      )
    }
    return approvalToken
  }

  async deleteApprovalToken(repo: string, pending?: boolean): Promise<void> {
    const res = await this.call(() => this.remote.deleteApprovalToken(repo, pending))
    // Always remove any leftover local offline token so stale checkouts/<key>/approvals/
    // files never accumulate after the board returns online.
    this.tokenCache(repo).removeToken(repo, pending === true)
    if (res.ok) return
  }

  async recordApprovedCommit(entry: CommitLedgerEntry): Promise<void> {
    const res = await this.call(() => this.remote.recordApprovedCommit(entry))
    if (res.ok) return
    this.cache.queue("approvals", ledgerEntryId(entry), "ledger", "new", entry, this.now().toISOString())
  }

  async isCommitApproved(repo: string, sha: string): Promise<boolean> {
    const res = await this.call(() => this.remote.isCommitApproved(repo, sha))
    if (res.ok) return res.value
    // The ledger is the board's: a queued entry is not on the board yet, so it does not
    // answer the question (D2 - the push stays fail-closed until the ledger entry landed).
    return this.cachedLedger(repo).some((entry) => entry.sha === sha)
  }

  async isTreeApproved(repo: string, tree: string): Promise<boolean> {
    const res = await this.call(() => this.remote.isTreeApproved(repo, tree))
    if (res.ok) return res.value
    return this.cachedLedger(repo).some((entry) => entry.tree === tree)
  }

  async listApprovedCommits(repo: string): Promise<CommitLedgerEntry[]> {
    const res = await this.call(() => this.remote.listApprovedCommits(repo))
    if (res.ok) {
      this.snapshot.writeLedger(repo, res.value)
      return res.value
    }
    return this.cachedLedger(repo)
  }

  /**
   * The approvals that rattorney queued itself and that the board does not hold yet.
   *
   * The approval rattorney holds is one rattorney holds whether or not it has reached the
   * board yet (SRQ-RAT-162).
   */
  listQueuedApprovals(): QueuedApproval[] {
    return queuedApprovals(this.listAllCaches())
  }

  // --- Tasks & incidents ---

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

  async putTaskIfMatch(task: Task, expectedRev: string | undefined): Promise<void> {
    await this.write("tasks", task.id, "put-if-match", expectedRev ?? "new", task, () =>
      this.remote.putTaskIfMatch(task, expectedRev),
    )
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

  // --- Memories ---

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

  // --- The sync ---

  /** Trigger a single-flight background replay whenever the board answers with pending writes queued. */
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

  /**
   * Best-effort automatic outbox drain on reconnect.
   *
   * Single-flight within this process and lockfile-guarded across processes so concurrent
   * calls never double-replay. Uses `replayOnly: true` so background sync drains pending
   * writes and refreshes affected repository ledgers without downloading full multi-database
   * snapshots; backs off after failures so callers never spin-loop against a slow board.
   */
  async tryAutoSync(): Promise<SyncReport | undefined> {
    if (this.autoSyncInFlight) return await this.autoSyncInFlight
    if (!this.hasPendingWrites()) return undefined
    const run = (async (): Promise<SyncReport | undefined> => {
      const release = tryAcquireSyncLock(this.layout.snapshotDir, this.now)
      if (!release) return undefined
      try {
        const repoKeys = [
          ...new Set(
            this.allUniqueOutboxEntries()
              .filter((entry) => entry.db === "approvals" && entry.state === "pending")
              .map((entry) => (entry.latest as CommitLedgerEntry | undefined)?.repo)
              .filter((repo): repo is string => Boolean(repo)),
          ),
        ]
        const report = await this.syncEngine.sync({ repoKeys, replayOnly: true })
        this.pruneEmptyCheckouts()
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

  /** Replay the outbox and refresh the snapshot (or ledgers only with `replayOnly: true`). */
  async sync(
    options: { repoKeys?: string[]; dryRun?: boolean; replayOnly?: boolean } = {},
  ): Promise<SyncReport> {
    if (this.autoSyncInFlight) await this.autoSyncInFlight
    const report = await this.syncEngine.sync(options)
    if (!options.dryRun) this.pruneEmptyCheckouts()
    return report
  }

  /** Resolve a parked conflict - in favour of the board or in favour of the client. */
  async resolveConflict(key: string, keep: "board" | "client"): Promise<{ ok: boolean; message: string }> {
    return await this.syncEngine.resolveConflict(key, keep)
  }

  /** The parked conflicts of this checkout - the writes that wait for a decision. */
  listConflicts() {
    return this.syncEngine.listConflicts()
  }

  /** The ledger of one repository from the cache - the board's answer, never a queued one. */
  private cachedLedger(repo: string): CommitLedgerEntry[] {
    const entries = this.cache.readLedger(repo)
    if (entries.length === 0) {
      throw new StoreUnavailableError(
        `The board ${this.endpoint} is unreachable and the offline cache holds no ledger of ${repo}.`,
      )
    }
    return entries
  }

  /** Cross-repository tree lookup: asks the board directly and fails closed when unreachable. */
  async isTreeApprovedAnywhere(tree: string): Promise<boolean> {
    return await this.remote.isTreeApprovedAnywhere(tree)
  }
}

/** The identity of a ledger entry - the board names it after the repository and the commit. */
function ledgerEntryId(entry: CommitLedgerEntry): string {
  return `commit:${entry.repo}:${entry.sha}`
}
