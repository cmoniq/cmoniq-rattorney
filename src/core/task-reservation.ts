import { ConflictError, type Store } from "../store/types.js"
import { observeExpiredReservation, type ReservationTelemetryOrigin } from "./reservation-telemetry.js"
import { classifyTask, loadPredecessorClosure, type TaskClassification } from "./task-classification.js"
import { isReservationActive, type Task } from "./work-model.js"

/** How long a task stays reserved for the session that opened it (`SRQ-RAT-220`). */
const RESERVATION_MS = 5 * 60_000

/** Tries to reserve a task: another session can open or claim it between the read and the write. */
const MAX_OPEN_ATTEMPTS = 3

/** Why a task is not reserved, in the words of the answer. */
const NOT_RESERVED = {
  nameless: "the call names no session",
  changed: "other sessions keep changing the task",
  offline: "the store is offline",
  failed: "the store did not save the reservation",
} as const

/** One task as a session sees it when it opens the task. */
export interface OpenedTask {
  /** The task with its running reservation; a reservation that has ended is left out. */
  task: Task
  classification: TaskClassification
  /** Set for an open task that nobody has claimed: the claim comes before the work (`SRQ-RAT-221`). */
  claimHint?: string
}

/**
 * Open a task for a session.
 *
 * An open task that nobody has claimed is reserved for the session that opens it, so no other
 * session claims it while this one still reads. The reservation stands beside the claim: it changes
 * neither the status nor the history of the task, and one that already runs keeps its end.
 *
 * @returns nothing when the task does not exist.
 */
export async function openTask(
  store: Store,
  taskId: string,
  sessionId: string | undefined,
  now: Date = new Date(),
  origin: ReservationTelemetryOrigin = "unknown",
): Promise<OpenedTask | undefined> {
  const callerSession = sessionId?.trim() || undefined
  for (let attempt = 1; ; attempt += 1) {
    const stored = await store.getTask(taskId)
    if (!stored) return undefined
    const nowMs = now.getTime()
    observeExpiredReservation({ task: stored.value, nowMs, operation: "open_task", origin })
    const task = withoutEndedReservation(stored.value, nowMs)
    const closure = await loadPredecessorClosure(store, [task])
    const classification = classifyTask(task, closure, nowMs, { sessionId: callerSession })
    if (!isOpenAndUnclaimed(classification)) return { task, classification }
    if (task.reservation) return { task, classification, claimHint: claimHintFor(task) }
    if (!callerSession) return { task, classification, claimHint: claimHintFor(task, "nameless") }

    const reserved: Task = {
      ...task,
      reservation: {
        sessionId: callerSession,
        reservedAt: now.toISOString(),
        expiresAt: new Date(nowMs + RESERVATION_MS).toISOString(),
      },
    }
    const saved = await saveReservation(store, reserved, stored.rev)
    if (saved === "saved") {
      const reservedClassification = classifyTask(reserved, closure, nowMs, { sessionId: callerSession })
      return { task: reserved, classification: reservedClassification, claimHint: claimHintFor(reserved) }
    }
    // Whoever was faster may hold the task by now, and the answer has to say so.
    if (saved === "changed" && attempt < MAX_OPEN_ATTEMPTS) continue
    return { task, classification, claimHint: claimHintFor(task, saved) }
  }
}

/** The hint for a task that a session has just updated, or nothing when the task is claimed or not open. */
export async function claimHintOf(
  store: Store,
  updated: Task,
  now: Date = new Date(),
  origin: ReservationTelemetryOrigin = "unknown",
): Promise<string | undefined> {
  const nowMs = now.getTime()
  observeExpiredReservation({ task: updated, nowMs, operation: "update_task", origin })
  const task = withoutEndedReservation(updated, nowMs)
  const classification = classifyTask(task, await loadPredecessorClosure(store, [task]), nowMs)
  return isOpenAndUnclaimed(classification) ? claimHintFor(task) : undefined
}

/** A claimed task never has this status: a running claim makes it `ongoing`, and an ended one leaves it so. */
function isOpenAndUnclaimed(classification: TaskClassification): boolean {
  return classification.effectiveStatus === "open"
}

function withoutEndedReservation(task: Task, nowMs: number): Task {
  if (task.reservation === undefined || isReservationActive(task.reservation, nowMs)) return task
  const shown = { ...task }
  delete shown.reservation
  return shown
}

/**
 * Save a reservation, or name what stood against it.
 *
 * Other sessions have to see a reservation at once, so it never waits in the outbox of an offline
 * store. A failure is an answer and no error: the task can be read without its reservation.
 */
async function saveReservation(
  store: Store,
  reserved: Task,
  rev: string | undefined,
): Promise<"saved" | "changed" | "offline" | "failed"> {
  try {
    if (store.putTaskIfOnline) {
      return (await store.putTaskIfOnline(reserved, rev)) ? "saved" : "offline"
    }
    await store.putTaskIfMatch(reserved, rev)
    return "saved"
  } catch (err) {
    return err instanceof ConflictError ? "changed" : "failed"
  }
}

function claimHintFor(task: Task, notReserved?: keyof typeof NOT_RESERVED): string {
  const reservation = task.reservation
    ? ` It is reserved for session ${task.reservation.sessionId} until ${task.reservation.expiresAt}: until then no other session can claim it.`
    : notReserved
      ? ` It is not reserved, because ${NOT_RESERVED[notReserved]}.`
      : ""
  return `No session has claimed this task.${reservation} Before you work on it, claim it with claim_task (CLI: rattorney task claim ${task.id}).`
}
