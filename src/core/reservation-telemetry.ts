import { createHash, randomUUID } from "node:crypto"
import { VERSION } from "../cli/help.js"
import { RESERVATION_ENDED, RESERVATION_READY_OMITTED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { isReservationActive, type Task, type TaskReservation } from "./work-model.js"

/**
 * Local structured telemetry for 5-minute task reservations (reconciliation concept v2 §5).
 *
 * Invariants:
 * - Written strictly to the local structured log archive, never into task versions or task documents.
 * - Privacy-preserving: emits only structured identifiers, counts, timestamps, and stable codes —
 *   never prompt text, command lines, outputs, credentials, task bodies/titles, or free-form notes.
 * - Non-blocking and non-mutating: logging failures are swallowed so telemetry can never delay,
 *   veto, renew a lease, or alter an operation result.
 * - A rival contender that was refused or omitted is never attributed to the holder's attempt.
 */

/** Caller surface where a reservation observation originated. */
export type ReservationTelemetryOrigin = "cli" | "mcp" | "http" | "unknown"

/** Final disposition of an ended reservation. */
export type ReservationEndedDisposition = "claimed_by_holder" | "expired_unused" | "met_by_other"

/** Operation that observed an ended reservation. */
export type ReservationEndOperation = "claim_task" | "open_task" | "list_ready_tasks" | "update_task"

interface RivalEncounterCounts {
  readyOmissions: number
  refusedClaims: number
}

/** Upper bound on in-memory dedup/encounter entries so long-lived servers stay bounded. */
const MAX_TRACKED_RESERVATIONS = 2048

const rivalEncounters = new Map<string, RivalEncounterCounts>()
const reportedEndedReservations = new Set<string>()

function pruneMapIfFull<K, V>(map: Map<K, V>): void {
  if (map.size < MAX_TRACKED_RESERVATIONS) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}

function pruneSetIfFull<T>(set: Set<T>): void {
  if (set.size < MAX_TRACKED_RESERVATIONS) return
  const oldest = set.values().next().value
  if (oldest !== undefined) set.delete(oldest)
}

/** Stable local deduplication key for one reservation instance. */
export function reservationKeyOf(taskId: string, reservation: TaskReservation): string {
  const digest = createHash("sha256")
    .update(`${taskId}\u0000${reservation.sessionId}\u0000${reservation.reservedAt}\u0000${reservation.expiresAt}`)
    .digest("hex")
    .slice(0, 16)
  return `res:${digest}`
}

function recordRivalEncounter(key: string, kind: "readyOmissions" | "refusedClaims"): void {
  const existing = rivalEncounters.get(key)
  if (existing) {
    existing[kind] += 1
    return
  }
  pruneMapIfFull(rivalEncounters)
  rivalEncounters.set(key, {
    readyOmissions: kind === "readyOmissions" ? 1 : 0,
    refusedClaims: kind === "refusedClaims" ? 1 : 0,
  })
}

function emitSafe(message: string, fields: Record<string, unknown>): void {
  try {
    getLogger().info(message, fields)
  } catch {
    // Logging never delays, throws, or vetoes a task operation (§5).
  }
}

/** Record that a rival session's claim was refused because of an active reservation. */
export function recordRivalClaimRefusal(
  task: Pick<Task, "id">,
  reservation: TaskReservation,
): void {
  try {
    recordRivalEncounter(reservationKeyOf(task.id, reservation), "refusedClaims")
  } catch {
    // Non-blocking telemetry.
  }
}

/**
 * Emit one structured event per caller ready-list query from which one or more reserved tasks
 * were excluded solely because another session held their 5-minute reservation.
 */
export function observeReadyListReservationOmissions(params: {
  readonly omitted: readonly Task[]
  readonly returnedCount: number
  readonly callerSessionId?: string
  readonly nowMs: number
  readonly origin?: ReservationTelemetryOrigin
}): void {
  if (params.omitted.length === 0) return
  try {
    const sorted = [...params.omitted].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const omittedTaskIds: string[] = []
    const reservationKeys: string[] = []
    const projects = new Set<string>()

    for (const task of sorted) {
      if (!task.reservation) continue
      const key = reservationKeyOf(task.id, task.reservation)
      omittedTaskIds.push(task.id)
      reservationKeys.push(key)
      projects.add(task.project)
      recordRivalEncounter(key, "readyOmissions")
    }
    if (omittedTaskIds.length === 0) return

    emitSafe("ready list omitted reserved task(s)", {
      event: RESERVATION_READY_OMITTED,
      event_id: `res-omit:${randomUUID()}`,
      observed_at: new Date(params.nowMs).toISOString(),
      tool_version: VERSION,
      operation: "list_ready_tasks",
      outcome: "omitted",
      reason: "reserved_by_other_session",
      origin: params.origin ?? "unknown",
      task_id: omittedTaskIds[0],
      omitted_task_ids: omittedTaskIds,
      reservation_keys: reservationKeys,
      projects: [...projects].sort(),
      omitted_count: omittedTaskIds.length,
      returned_count: params.returnedCount,
      caller_session_id: params.callerSessionId?.trim() || "anonymous",
    })
  } catch {
    // Non-blocking telemetry.
  }
}

function emitEndedReservation(params: {
  readonly task: Pick<Task, "id" | "project">
  readonly reservation: TaskReservation
  readonly disposition: ReservationEndedDisposition
  readonly reason: string
  readonly operation: ReservationEndOperation
  readonly nowMs: number
  readonly origin?: ReservationTelemetryOrigin
  readonly encounters: RivalEncounterCounts
}): void {
  const key = reservationKeyOf(params.task.id, params.reservation)
  if (reportedEndedReservations.has(key)) return
  pruneSetIfFull(reportedEndedReservations)
  reportedEndedReservations.add(key)
  rivalEncounters.delete(key)

  const metByOther = params.encounters.readyOmissions > 0 || params.encounters.refusedClaims > 0
  emitSafe("task reservation ended", {
    event: RESERVATION_ENDED,
    event_id: `res-ended:${key}`,
    reservation_key: key,
    observed_at: new Date(params.nowMs).toISOString(),
    tool_version: VERSION,
    operation: params.operation,
    outcome: params.disposition,
    reason: params.reason,
    origin: params.origin ?? "unknown",
    task_id: params.task.id,
    project: params.task.project,
    holder_session_id: params.reservation.sessionId,
    reserved_at: params.reservation.reservedAt,
    expires_at: params.reservation.expiresAt,
    met_by_other: metByOther,
    rival_ready_omissions: params.encounters.readyOmissions,
    rival_refused_claims: params.encounters.refusedClaims,
  })
}

/**
 * Record that an active reservation ended because its holder successfully claimed the task.
 *
 * Called strictly after the claim write commits so a failed or raced claim never records a
 * holder claim.
 */
export function observeReservationClaimedByHolder(params: {
  readonly task: Pick<Task, "id" | "project">
  readonly reservation: TaskReservation
  readonly nowMs: number
  readonly origin?: ReservationTelemetryOrigin
}): void {
  try {
    const key = reservationKeyOf(params.task.id, params.reservation)
    const encounters = rivalEncounters.get(key) ?? { readyOmissions: 0, refusedClaims: 0 }
    const metByOther = encounters.readyOmissions > 0 || encounters.refusedClaims > 0
    emitEndedReservation({
      task: params.task,
      reservation: params.reservation,
      disposition: "claimed_by_holder",
      reason: metByOther ? "holder_claimed_after_rival" : "holder_claimed",
      operation: "claim_task",
      nowMs: params.nowMs,
      origin: params.origin,
      encounters,
    })
  } catch {
    // Non-blocking telemetry.
  }
}

/**
 * Observe a task carrying an expired reservation and emit its ended disposition once.
 *
 * Never mutates the task document or its version history. Deduplicated by `reservation_key`
 * so repeated reads of a task whose expired reservation has not been overwritten yet emit at
 * most one ended-reservation event.
 */
export function observeExpiredReservation(params: {
  readonly task: Pick<Task, "id" | "project" | "reservation">
  readonly nowMs: number
  readonly operation: ReservationEndOperation
  readonly origin?: ReservationTelemetryOrigin
}): void {
  const reservation = params.task.reservation
  if (!reservation || isReservationActive(reservation, params.nowMs)) return
  try {
    const key = reservationKeyOf(params.task.id, reservation)
    if (reportedEndedReservations.has(key)) return
    const encounters = rivalEncounters.get(key) ?? { readyOmissions: 0, refusedClaims: 0 }
    const metByOther = encounters.readyOmissions > 0 || encounters.refusedClaims > 0
    emitEndedReservation({
      task: params.task,
      reservation,
      disposition: metByOther ? "met_by_other" : "expired_unused",
      reason: metByOther ? "expired_after_rival_encounter" : "expired_unused",
      operation: params.operation,
      nowMs: params.nowMs,
      origin: params.origin,
      encounters,
    })
  } catch {
    // Non-blocking telemetry.
  }
}

/** Clear in-process deduplication and rival-encounter state (for test isolation). */
export function resetReservationTelemetryState(): void {
  rivalEncounters.clear()
  reportedEndedReservations.clear()
}
