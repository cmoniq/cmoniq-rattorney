import type { Incident, Task } from "../../core/work-model.js"
import type { Memory } from "../../core/memory-model.js"
import {
  ConflictError,
  SchemaVersionError,
  StoreUnavailableError,
  UnknownOpError,
} from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import { type OfflineDb, type OutboxEntry, type ParkedConflict } from "./outbox.js"
import type { OfflineCache } from "./cache.js"
import { outageCauseFromError, type OutageCause } from "./outage-marker.js"
import { isSameRecord } from "./records.js"
import { finishApplied } from "./finish-applied.js"
import { pullSnapshot } from "./pull.js"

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
  /** The session that writes the entries - a parked conflict names it. */
  sessionId: string
  /** The clock - a test can freeze it. */
  now: () => Date
  /** Confirm and hold the offline latch when the board did not answer. */
  markOffline: (cause: OutageCause) => Promise<void> | void
  /** Release the offline latch: the board answered. */
  releaseOffline: () => void
}

/**
 * The deferred sync for shared work items (`tasks`, `incidents`, `memories`): the board takes
 * the queued writes, and the snapshot takes the board.
 *
 * A write the board refuses is parked with both versions: never overwritten, never lost, and
 * never decided by the tool.
 */
export class OfflineSync {
  constructor(private readonly ctx: SyncContext) {}

  /**
   * Replay the outbox and refresh the board snapshot.
   *
   * Replaying queued writes first guarantees that outbox entries drain even when a bulk
   * snapshot pull later times out. Passing `replayOnly: true` drains pending writes without
   * downloading full database snapshots.
   */
  async sync(
    options: { dryRun?: boolean; replayOnly?: boolean } = {},
  ): Promise<SyncReport> {
    const report: SyncReport = { pulled: [], outcomes: [], pending: 0, parked: 0, rejected: 0 }
    const outcomes = options.dryRun ? this.preview() : await this.replay()
    report.outcomes = outcomes
    report.pending = outcomes.filter((outcome) => outcome.state === "pending").length
    report.parked = outcomes.filter((outcome) => outcome.state === "parked").length
    report.rejected = outcomes.filter((outcome) => outcome.state === "rejected").length
    if (!options.dryRun && report.pending === 0) {
      if (options.replayOnly) {
        this.ctx.releaseOffline()
      } else {
        report.pulled = await pullSnapshot(this.ctx)
      }
    }
    return report
  }

  private collectPending(): OutboxEntry[] {
    return this.ctx.cache.outbox
      .list()
      .filter((entry) => entry.state === "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq)
  }

  /** What the outbox would hand over - the dry run of the sync. */
  private preview(): SyncOutcome[] {
    return this.collectPending().map((entry) => ({
      db: entry.db,
      recordId: entry.recordId,
      state: "pending" as const,
    }))
  }

  /** Hand the queued writes to the board in the order they were made. */
  private async replay(): Promise<SyncOutcome[]> {
    const outcomes: SyncOutcome[] = []
    const pending = this.collectPending()
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]!
      const outcome = await this.push(entry)
      outcomes.push(outcome)
      if (outcome.state === "pending") {
        // The board is unreachable again: the rest of the outbox waits.
        for (const rest of pending.slice(i + 1)) {
          outcomes.push({ db: rest.db, recordId: rest.recordId, state: "pending" })
        }
        return outcomes
      }
    }
    return outcomes
  }

  /** Hand one queued write to the board and record what the board answered. */
  private async push(entry: OutboxEntry): Promise<SyncOutcome> {
    const now = this.ctx.now().toISOString()
    const sent = entry.latest
    const cache = this.ctx.cache
    // Remember the version in flight so a concurrent local write during sync is not lost.
    cache.outbox.put({ ...entry, sent, updatedAt: now })
    const base = entry.base === "new" ? undefined : entry.base
    try {
      if (entry.db === "tasks") {
        await this.ctx.remote.putTaskIfMatch(sent as Task, base)
      } else if (entry.db === "incidents") {
        await this.ctx.remote.putIncidentIfMatch(sent as Incident, base)
      } else {
        await this.ctx.remote.putMemory(sent as Memory)
      }
    } catch (err) {
      return await this.classify(entry, err, now)
    }
    await cache.learnRevision(this.ctx.remote, entry.db, entry.recordId)
    const learnedRev = cache.snapshot.readDoc(entry.db, entry.recordId)?.rev
    finishApplied(cache, entry, sent, learnedRev, now)
    return { db: entry.db, recordId: entry.recordId, state: "written" }
  }

  /** Classify an error returned by the board (§10.2). */
  private async classify(entry: OutboxEntry, err: unknown, now: string): Promise<SyncOutcome> {
    const cache = this.ctx.cache
    if (err instanceof StoreUnavailableError) {
      await this.ctx.markOffline(outageCauseFromError(err, `sync:${entry.db}`))
      return { db: entry.db, recordId: entry.recordId, state: "pending" }
    }
    if (err instanceof SchemaVersionError) {
      const reason = `the board refused the schema version ${err.foundVersion} (supported: ${err.supportedVersion})`
      cache.outbox.put({ ...entry, state: "rejected", reason, updatedAt: now })
      return { db: entry.db, recordId: entry.recordId, state: "rejected", reason }
    }
    if (err instanceof UnknownOpError) {
      const reason = `the board does not know the operation ${err.op} - the write cannot be guarded`
      cache.outbox.put({ ...entry, state: "rejected", reason, updatedAt: now })
      return { db: entry.db, recordId: entry.recordId, state: "rejected", reason }
    }
    if (err instanceof ConflictError) {
      const boardVersion = await this.readBoardVersion(entry)
      if (boardVersion && isSameRecord(boardVersion.value, entry.latest)) {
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

  /** The board's current version of the document a write wanted to change. */
  private async readBoardVersion(
    entry: OutboxEntry,
  ): Promise<{ value: unknown; rev?: string } | undefined> {
    try {
      if (entry.db === "tasks") return await this.ctx.remote.getTask(entry.recordId)
      if (entry.db === "incidents") return await this.ctx.remote.getIncident(entry.recordId)
      return await this.ctx.remote.getMemory(entry.recordId)
    } catch {
      return undefined
    }
  }

  /**
   * Resolve a parked conflict: "board" drops the refused write; "client" replays it against
   * the revision the board holds now.
   */
  async resolveConflict(key: string, keep: "board" | "client"): Promise<{ ok: boolean; message: string }> {
    const [db, recordId] = key.split("/")
    if (!db || !recordId) {
      return { ok: false, message: `The conflict "${key}" does not name a database and a document.` }
    }
    const decodedId = decodeURIComponent(recordId)
    const entry = this.ctx.cache.outbox.get(db as OfflineDb, decodedId)
    if (!entry) return { ok: false, message: `The outbox holds no entry "${key}".` }
    if (entry.state !== "parked") {
      return { ok: false, message: `The entry "${key}" is ${entry.state}, not parked.` }
    }
    if (keep === "board") {
      this.ctx.cache.outbox.remove(entry.db, entry.recordId)
      return { ok: true, message: `The refused write of ${key} was dropped - the board's version stands.` }
    }
    const boardRev = entry.conflict?.boardRev
    if (!boardRev) {
      return {
        ok: false,
        message: `The revision of ${key} on the board is unknown - a write that cannot be guarded must not land.`,
      }
    }
    const outcome = await this.push({ ...entry, base: boardRev, state: "pending" })
    if (outcome.state === "written" || outcome.state === "already-applied") {
      return { ok: true, message: `The refused write of ${key} was written with the board's revision.` }
    }
    return { ok: false, message: `The refused write of ${key} was not written: ${outcome.reason ?? outcome.state}.` }
  }

  /** The parked conflicts waiting for a decision. */
  listConflicts(): OutboxEntry[] {
    return this.ctx.cache.outbox.parked()
  }
}
