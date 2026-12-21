import type { MessageRecord } from "../../core/model.js"
import type { Incident, Task } from "../../core/work-model.js"
import type { Memory } from "../../core/memory-model.js"
import {
  ConflictError,
  SchemaVersionError,
  StoreUnavailableError,
  UnknownOpError,
  type CommitLedgerEntry,
} from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import {
  collectUniqueOutboxItems,
  outboxKey,
  type OfflineDb,
  type OutboxEntry,
  type ParkedConflict,
} from "./outbox.js"
import type { OfflineCache } from "./cache.js"
import type { SnapshotDoc } from "./snapshot.js"
import { isSameRecord } from "./records.js"
import { finishApplied } from "./finish-applied.js"

/** One queued write paired with the checkout cache that owns its outbox. */
type QueuedItem = { cache: OfflineCache; entry: OutboxEntry }

/** What the sync did with one queued write. */
export interface SyncOutcome {
  db: OfflineDb
  recordId: string
  state: "written" | "already-applied" | "parked" | "rejected" | "pending"
  reason?: string
}

/** What the sync did. */
export interface SyncReport {
  pulled: { db: string; count: number }[]
  outcomes: SyncOutcome[]
  pending: number
  parked: number
  rejected: number
}

/** The pieces the sync works with. */
export interface SyncContext {
  /** The board behind the cache. */
  remote: RemoteHttpStore
  /** The durable cache: the snapshot and the outbox. */
  cache: OfflineCache
  /** Every checkout cache under the cache root, so sync drains deleted worktrees too. */
  listCaches?: () => OfflineCache[]
  /** The session that writes the entries - a parked conflict names it. */
  sessionId: string
  /** The clock - a test can freeze it. */
  now: () => Date
  /** Hold the offline latch: the board did not answer. */
  markOffline: () => void
  /** Release the offline latch: the board answered. */
  releaseOffline: () => void
}

/**
 * The deferred sync: the board takes the queued writes, and the snapshot takes the board.
 *
 * The pull replaces the snapshot - the board is the only authority - and the replay hands
 * the queued writes over in the order they were made. A write the board refuses is parked
 * with both versions: never overwritten, never lost, and never decided by the tool.
 */
export class OfflineSync {
  constructor(private readonly ctx: SyncContext) {}

  /**
   * Pull the board and replay the outbox.
   *
   * The pull replaces the snapshot (the board is the only authority), the replay hands the
   * queued writes over in the order they were made. A write the board refuses is parked
   * with both versions - never overwritten, never lost.
   */
  async sync(options: { repoKeys?: string[]; dryRun?: boolean } = {}): Promise<SyncReport> {
    const report: SyncReport = { pulled: [], outcomes: [], pending: 0, parked: 0, rejected: 0 }
    if (!options.dryRun) {
      report.pulled = await this.pull(options.repoKeys ?? [])
    }
    const outcomes = options.dryRun ? this.preview() : await this.replay()
    report.outcomes = outcomes
    report.pending = outcomes.filter((outcome) => outcome.state === "pending").length
    report.parked = outcomes.filter((outcome) => outcome.state === "parked").length
    report.rejected = outcomes.filter((outcome) => outcome.state === "rejected").length
    return report
  }

  /** Every checkout cache to drain during sync and conflict commands. */
  private caches(): OfflineCache[] {
    return this.ctx.listCaches ? this.ctx.listCaches() : [this.ctx.cache]
  }

  /** Collect every pending write across the shared outbox and all checkouts without duplicates. */
  private collectPending(): QueuedItem[] {
    return collectUniqueOutboxItems(this.caches(), (entry) => entry.state === "pending").sort(
      (a, b) => a.entry.createdAt.localeCompare(b.entry.createdAt) || a.entry.seq - b.entry.seq,
    )
  }

  /** What the outboxes would hand over - the dry run of the sync. */
  private preview(): SyncOutcome[] {
    return this.collectPending().map(({ entry }) => ({ db: entry.db, recordId: entry.recordId, state: "pending" as const }))
  }

  /** Read the board and replace the snapshot with what it says. */
  private async pull(repoKeys: string[]): Promise<{ db: string; count: number }[]> {
    const pulledAt = this.ctx.now().toISOString()
    const summary: { db: string; count: number }[] = []

    const messages = await this.ctx.remote.listAllMessages({})
    const known = this.ctx.cache.snapshot.readDocs<MessageRecord>("requests")
    const docs = new Map<string, SnapshotDoc<MessageRecord>>()
    for (const record of messages) {
      const prev = known.get(record.id)
      const keepRev = prev?.rev !== undefined && isSameRecord(prev.value, record)
      docs.set(record.id, keepRev ? { value: record, rev: prev.rev } : { value: record })
    }
    await this.fillRevisions(docs)
    this.ctx.cache.snapshot.replaceDocs("requests", docs, pulledAt)
    summary.push({ db: "requests", count: docs.size })

    const tasks = await this.ctx.remote.listTasks()
    this.ctx.cache.snapshot.replaceDocs(
      "tasks",
      new Map(tasks.map((doc) => [doc.value.id, doc] as const)),
      pulledAt,
    )
    summary.push({ db: "tasks", count: tasks.length })

    const incidents = await this.ctx.remote.listIncidents()
    this.ctx.cache.snapshot.replaceDocs(
      "incidents",
      new Map(incidents.map((doc) => [doc.value.id, doc] as const)),
      pulledAt,
    )
    summary.push({ db: "incidents", count: incidents.length })

    const memories = await this.ctx.remote.listMemories()
    this.ctx.cache.snapshot.replaceDocs(
      "memories",
      new Map(memories.map((doc) => [doc.value.id, doc] as const)),
      pulledAt,
    )
    summary.push({ db: "memories", count: memories.length })

    for (const repoKey of repoKeys) {
      const entries = await this.ctx.remote.listApprovedCommits(repoKey)
      this.ctx.cache.snapshot.writeLedger(repoKey, entries)
      summary.push({ db: `approvals:${repoKey}`, count: entries.length })
    }

    // The pull answered: the board is back. The latch is released, so the store talks to
    // it again instead of waiting out the timeout of the offline state.
    this.ctx.releaseOffline()
    return summary
  }

  /**
   * Learn the revision of the documents of the requests database.
   *
   * A listing of the board does not carry the revisions, and the revision is what the next
   * write rests on - so the pull asks for the ones it does not know yet.
   */
  private async fillRevisions(docs: Map<string, SnapshotDoc<MessageRecord>>): Promise<void> {
    const missing: string[] = []
    for (const [id, doc] of docs) {
      if (!doc.rev) missing.push(id)
    }
    const concurrency = 8
    for (let i = 0; i < missing.length; i += concurrency) {
      const batch = missing.slice(i, i + concurrency)
      const fetched = await Promise.all(
        batch.map(async (id) => {
          try {
            return await this.ctx.remote.getMessage(id)
          } catch {
            return undefined
          }
        }),
      )
      for (const doc of fetched) {
        if (doc) docs.set(doc.value.id, { value: doc.value, ...(doc.rev ? { rev: doc.rev } : {}) })
      }
    }
  }

  /** Hand the queued writes of every checkout to the board, in the order they were made. */
  private async replay(): Promise<SyncOutcome[]> {
    const outcomes: SyncOutcome[] = []
    let pending = this.collectPending()
    let progress = true
    while (progress) {
      progress = false
      for (const item of [...pending]) {
        if (this.hasPendingDependency(item, pending)) continue
        const outcome = await this.push(item.cache, item.entry)
        outcomes.push(outcome)
        pending = pending.filter((candidate) => candidate !== item)
        progress = true
        if (outcome.state === "pending") {
          // The board is unreachable again: the rest of the outbox waits.
          for (const rest of pending) {
            outcomes.push({ db: rest.entry.db, recordId: rest.entry.recordId, state: "pending" })
          }
          return outcomes
        }
      }
    }
    for (const item of pending) {
      outcomes.push({ db: item.entry.db, recordId: item.entry.recordId, state: "pending" })
    }
    return outcomes
  }

  /** Whether the entry a write depends on is still waiting in any checkout outbox. */
  private hasPendingDependency(item: QueuedItem, pending: QueuedItem[]): boolean {
    if (item.entry.dependsOn) {
      const [db, recordId] = item.entry.dependsOn.split("/")
      if (db && recordId && item.cache.outbox.get(db as OfflineDb, decodeURIComponent(recordId))?.state === "pending") {
        return true
      }
    }
    if (item.entry.db !== "approvals") return false
    const requestId = (item.entry.latest as CommitLedgerEntry | undefined)?.requestId
    if (!requestId) return false
    return pending.some(
      ({ entry }) =>
        entry.db === "requests" &&
        ((entry.latest as MessageRecord | undefined)?.requests ?? []).some((req) => req.id === requestId),
    )
  }

  /** Hand one queued write to the board and record what the board answered. */
  private async push(cache: OfflineCache, entry: OutboxEntry): Promise<SyncOutcome> {
    const now = this.ctx.now().toISOString()
    const sent = entry.latest
    // The version that is on its way is remembered: a change during the sync is not lost,
    // and a lost answer is re-sent exactly.
    cache.outbox.put({ ...entry, sent, updatedAt: now })
    const base = entry.base === "new" ? undefined : entry.base
    try {
      if (entry.db === "requests") {
        await this.ctx.remote.putMessageIfMatchStrict(sent as MessageRecord, base)
      } else if (entry.db === "tasks") {
        await this.ctx.remote.putTaskIfMatch(sent as Task, base)
      } else if (entry.db === "incidents") {
        await this.ctx.remote.putIncidentIfMatch(sent as Incident, base)
      } else if (entry.db === "memories") {
        await this.ctx.remote.putMemory(sent as Memory)
      } else {
        await this.ctx.remote.recordApprovedCommit(sent as CommitLedgerEntry)
      }
    } catch (err) {
      return await this.classify(cache, entry, err, now)
    }
    await cache.learnRevision(this.ctx.remote, entry.db, entry.recordId)
    const learnedRev =
      entry.db === "approvals"
        ? undefined
        : cache.snapshot.readDoc(entry.db, entry.recordId)?.rev
    finishApplied(cache, entry, sent, learnedRev, now)
    return { db: entry.db, recordId: entry.recordId, state: "written" }
  }

  /**
   * Classify the answer of the board (§10.2).
   *
   * Three answers are possible: the write landed, the write was already there, or the
   * board refused it. The third one is parked with both versions - the developer's
   * decision, never a silent overwrite. The comparison happens in the client: the board
   * cannot hold a conflict document without a new operation (§11 of the design record).
   */
  private async classify(cache: OfflineCache, entry: OutboxEntry, err: unknown, now: string): Promise<SyncOutcome> {
    if (err instanceof StoreUnavailableError) {
      this.ctx.markOffline()
      return { db: entry.db, recordId: entry.recordId, state: "pending" }
    }
    if (err instanceof SchemaVersionError) {
      const reason = `the board refused the schema version ${err.foundVersion} (supported: ${err.supportedVersion})`
      this.reject(cache, entry, reason, now)
      return { db: entry.db, recordId: entry.recordId, state: "rejected", reason }
    }
    if (err instanceof UnknownOpError) {
      const reason = `the board does not know the operation ${err.op} - the write cannot be guarded`
      this.reject(cache, entry, reason, now)
      return { db: entry.db, recordId: entry.recordId, state: "rejected", reason }
    }
    if (err instanceof ConflictError) {
      const boardVersion = await this.readBoardVersion(entry)
      if (boardVersion && isSameRecord(boardVersion.value, entry.latest)) {
        // The write is already there - the answer was lost, not the write.
        finishApplied(cache, entry, entry.latest, boardVersion.rev, now)
        return { db: entry.db, recordId: entry.recordId, state: "already-applied" }
      }
      const conflict: ParkedConflict = {
        recordId: entry.recordId,
        db: entry.db,
        base: entry.base,
        ...(boardVersion?.rev ? { boardRev: boardVersion.rev } : {}),
        ...(boardVersion ? { boardValue: boardVersion.value } : {}),
        refusedValue: entry.latest,
        reason:
          entry.db === "memories"
            ? `the memory ${entry.recordId} exists on the board with a different body`
            : `the board holds another version of ${entry.recordId}`,
        at: now,
        session: this.ctx.sessionId,
      }
      cache.outbox.put({
        ...entry,
        state: "parked",
        reason: conflict.reason,
        conflict,
        updatedAt: now,
      })
      return { db: entry.db, recordId: entry.recordId, state: "parked", reason: conflict.reason }
    }
    throw err
  }

  /** Keep a rejected write with the reason why it was refused. */
  private reject(cache: OfflineCache, entry: OutboxEntry, reason: string, now: string): void {
    cache.outbox.put({ ...entry, state: "rejected", reason, updatedAt: now })
  }

  /** The board's current version of the document a write wanted to change. */
  private async readBoardVersion(
    entry: OutboxEntry,
  ): Promise<{ value: unknown; rev?: string } | undefined> {
    try {
      if (entry.db === "requests") return await this.ctx.remote.getMessage(entry.recordId)
      if (entry.db === "tasks") return await this.ctx.remote.getTask(entry.recordId)
      if (entry.db === "incidents") return await this.ctx.remote.getIncident(entry.recordId)
      if (entry.db === "memories") return await this.ctx.remote.getMemory(entry.recordId)
    } catch {
      return undefined
    }
    return undefined
  }

  /**
   * Resolve a parked conflict.
   *
   * "board" drops the refused write - the board's version stays. "client" writes the
   * refused version with the revision the board holds now, so the write lands only if
   * nothing changed in the meantime.
   */
  async resolveConflict(key: string, keep: "board" | "client"): Promise<{ ok: boolean; message: string }> {
    const [db, recordId] = key.split("/")
    if (!db || !recordId) {
      return { ok: false, message: `The conflict "${key}" does not name a database and a document.` }
    }
    const decodedId = decodeURIComponent(recordId)
    const caches = this.caches()
    let owner: OfflineCache | undefined
    let entry: OutboxEntry | undefined
    for (const cache of caches) {
      const candidate = cache.outbox.get(db as OfflineDb, decodedId)
      if (!candidate) continue
      if (!entry || (entry.state !== "parked" && candidate.state === "parked")) {
        owner = cache
        entry = candidate
      }
      if (candidate.state === "parked") break
    }
    if (!entry || !owner) return { ok: false, message: `The outbox holds no entry "${key}".` }
    if (entry.state !== "parked") {
      return { ok: false, message: `The entry "${key}" is ${entry.state}, not parked.` }
    }
    if (keep === "board") {
      owner.outbox.remove(entry.db, entry.recordId)
      return { ok: true, message: `The refused write of ${key} was dropped - the board's version stands.` }
    }
    const boardRev = entry.conflict?.boardRev
    if (!boardRev) {
      return {
        ok: false,
        message: `The revision of ${key} on the board is unknown - a write that cannot be guarded must not land.`,
      }
    }
    const outcome = await this.push(owner, { ...entry, base: boardRev, state: "pending" })
    if (outcome.state === "written" || outcome.state === "already-applied") {
      return { ok: true, message: `The refused write of ${key} was written with the board's revision.` }
    }
    return { ok: false, message: `The refused write of ${key} was not written: ${outcome.reason ?? outcome.state}.` }
  }

  /** The parked conflicts across the shared outbox and every checkout without duplicates. */
  listConflicts(): OutboxEntry[] {
    return collectUniqueOutboxItems(this.caches(), (entry) => entry.state === "parked").map(({ entry }) => entry)
  }
}
