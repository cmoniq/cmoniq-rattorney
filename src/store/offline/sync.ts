import type { Incident, Task } from "../../core/work-model.js"
import type { Memory } from "../../core/memory-model.js"
import {
  listOngoingTasks,
  rollbackConflictingTaskClaim,
  unapprovedOngoingConflicts,
} from "../../core/task-conflicts.js"
import {
  ConflictError,
  SchemaVersionError,
  StoreUnavailableError,
  UnknownOpError,
  type StoredDoc,
} from "../types.js"
import type { RemoteHttpStore } from "../remote.js"
import { outboxKey, type OfflineDb, type OutboxEntry, type ParkedConflict } from "./outbox.js"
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
  /** The remote server behind the cache. */
  remote: RemoteHttpStore
  /** The durable cache: the snapshot and the outbox. */
  cache: OfflineCache
  /** The session that writes the entries - a parked conflict names it. */
  sessionId: string
  /** The clock - a test can freeze it. */
  now: () => Date
  /** Confirm and hold the offline latch when the remote server did not answer. */
  markOffline: (cause: OutageCause) => Promise<void> | void
  /** Release the offline latch: the remote server answered. */
  releaseOffline: () => void
}

/**
 * The deferred sync for shared work items (`tasks`, `incidents`, `memories`): the remote server takes
 * the queued writes, and the snapshot takes the remote server.
 *
 * A write the remote server refuses is parked with both versions: never overwritten, never lost, and
 * never decided by the tool.
 */
export class OfflineSync {
  constructor(private readonly ctx: SyncContext) {}

  /**
   * Replay the outbox and refresh the remote server snapshot.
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

  /** Hand the queued writes to the remote server in the order they were made. */
  private async replay(): Promise<SyncOutcome[]> {
    const outcomes: SyncOutcome[] = []
    const pending = this.collectPending()
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]!
      const outcome = await this.push(entry)
      outcomes.push(outcome)
      if (outcome.state === "pending") {
        // The remote server is unreachable again: the rest of the outbox waits.
        for (const rest of pending.slice(i + 1)) {
          outcomes.push({ db: rest.db, recordId: rest.recordId, state: "pending" })
        }
        return outcomes
      }
    }
    return outcomes
  }

  /** Hand one queued write to the remote server and record what the remote server answered. */
  private async push(
    entry: OutboxEntry,
    options: { allowTaskConflict?: boolean } = {},
  ): Promise<SyncOutcome> {
    const now = this.ctx.now().toISOString()
    const sent = entry.latest
    const cache = this.ctx.cache
    // Remember the version in flight so a concurrent local write during sync is not lost.
    cache.outbox.put({ ...entry, sent, updatedAt: now })
    const base = entry.base === "new" ? undefined : entry.base
    try {
      if (entry.db === "tasks") {
        const parked = await this.pushTask(entry, sent as Task, base, now, options.allowTaskConflict === true)
        if (parked) return parked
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

  /**
   * Replay one queued task write, parking offline `open -> ongoing` claims that collide with an
   * unapproved ongoing conflicting task on the remote board (`SRQ-RAT-224`).
   */
  private async pushTask(
    entry: OutboxEntry,
    sentTask: Task,
    base: string | undefined,
    now: string,
    allowTaskConflict: boolean,
  ): Promise<SyncOutcome | undefined> {
    if (allowTaskConflict || sentTask.status !== "ongoing") {
      await this.ctx.remote.putTaskIfMatch(sentTask, base)
      return undefined
    }
    const boardDoc = await this.ctx.remote.getTask(entry.recordId)
    // Editing or renewing a task that is already `ongoing` on the remote server is never a new conflict.
    if (boardDoc?.value.status === "ongoing") {
      await this.ctx.remote.putTaskIfMatch(sentTask, base)
      return undefined
    }
    const preConflicts = unapprovedOngoingConflicts(sentTask, await listOngoingTasks(this.ctx.remote))
    if (preConflicts.length > 0) {
      return this.parkTaskClaimConflict(entry, sentTask, preConflicts, boardDoc, now)
    }
    await this.ctx.remote.putTaskIfMatch(sentTask, base)
    const postConflicts = unapprovedOngoingConflicts(sentTask, await listOngoingTasks(this.ctx.remote))
    if (postConflicts.length > 0) {
      if (sentTask.claim) {
        const restoreBase: Task = boardDoc?.value ?? { ...sentTask, status: "open" }
        await rollbackConflictingTaskClaim(this.ctx.remote, restoreBase, sentTask.claim, now)
      }
      const afterRollback = await this.ctx.remote.getTask(entry.recordId)
      return this.parkTaskClaimConflict(entry, sentTask, postConflicts, afterRollback ?? boardDoc, now)
    }
    return undefined
  }

  /** Park a queued offline claim that collides with an ongoing conflicting task on the remote server. */
  private parkTaskClaimConflict(
    entry: OutboxEntry,
    sentTask: Task,
    conflicts: readonly Task[],
    boardDoc: StoredDoc<Task> | undefined,
    now: string,
  ): SyncOutcome {
    const ongoing = conflicts
      .map((other) => `${other.id} (${other.claim ? `session ${other.claim.sessionId}` : "an unknown session"})`)
      .join(", ")
    const key = outboxKey("tasks", sentTask.id)
    const reason =
      `REFUSED: offline claim of task ${sentTask.id} conflicts with ongoing task(s) on the remote server (${ongoing}). ` +
      `Run \`rattorney sync resolve ${key} --keep remote\` to drop the offline claim or \`--keep local\` after user agreement to parallel work.`
    const conflict: ParkedConflict = {
      recordId: entry.recordId,
      db: entry.db,
      base: entry.base,
      ...(boardDoc?.rev ? { boardRev: boardDoc.rev } : {}),
      ...(boardDoc ? { boardValue: boardDoc.value } : {}),
      refusedValue: sentTask,
      reason,
      at: now,
      session: this.ctx.sessionId,
    }
    this.ctx.cache.outbox.put({
      ...entry,
      state: "parked",
      reason,
      conflict,
      updatedAt: now,
    })
    return { db: entry.db, recordId: entry.recordId, state: "parked", reason }
  }

  /** Classify an error returned by the remote server (§10.2). */
  private async classify(entry: OutboxEntry, err: unknown, now: string): Promise<SyncOutcome> {
    const cache = this.ctx.cache
    if (err instanceof StoreUnavailableError) {
      await this.ctx.markOffline(outageCauseFromError(err, `sync:${entry.db}`))
      return { db: entry.db, recordId: entry.recordId, state: "pending" }
    }
    if (err instanceof SchemaVersionError) {
      const reason = `the remote server refused the schema version ${err.foundVersion} (supported: ${err.supportedVersion})`
      cache.outbox.put({ ...entry, state: "rejected", reason, updatedAt: now })
      return { db: entry.db, recordId: entry.recordId, state: "rejected", reason }
    }
    if (err instanceof UnknownOpError) {
      const reason = `the remote server does not know the operation ${err.op} - the write cannot be guarded`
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
            ? `the memory ${entry.recordId} exists on the remote server with a different body`
            : `the remote server holds another version of ${entry.recordId}`,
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

  /** The remote server's current version of the document a write wanted to change. */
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
   * Resolve a parked conflict: "remote" (legacy alias "board") drops the refused write;
   * "local" (legacy alias "client") replays it against the revision the remote server holds now.
   */
  async resolveConflict(
    key: string,
    keep: "remote" | "local" | "board" | "client",
  ): Promise<{ ok: boolean; message: string }> {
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
    if (keep === "remote" || keep === "board") {
      this.ctx.cache.outbox.remove(entry.db, entry.recordId)
      return { ok: true, message: `The refused write of ${key} was dropped - the remote version stands.` }
    }
    const boardRev = entry.conflict?.boardRev
    if (!boardRev) {
      return {
        ok: false,
        message: `The revision of ${key} on the remote server is unknown - a write that cannot be guarded must not land.`,
      }
    }
    const outcome = await this.push(
      { ...entry, base: boardRev, state: "pending" },
      { allowTaskConflict: true },
    )
    if (outcome.state === "written" || outcome.state === "already-applied") {
      return { ok: true, message: `The refused write of ${key} was written with the remote server's revision.` }
    }
    return { ok: false, message: `The refused write of ${key} was not written: ${outcome.reason ?? outcome.state}.` }
  }

  /** The parked conflicts waiting for a decision. */
  listConflicts(): OutboxEntry[] {
    return this.ctx.cache.outbox.parked()
  }
}
