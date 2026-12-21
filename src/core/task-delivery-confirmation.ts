import { verifiedRevision } from "./task-revision.js"
import { appendNote } from "./task-notes.js"
import { checkFence } from "./work-outcome.js"
import { isTerminalStatus, type Task, type TaskNote } from "./work-model.js"

/**
 * The confirmation by hand that the post-landing steps of a landed task were repaired.
 *
 * A landing whose post-landing steps fail leaves the task at the delivery step `activate`, and the
 * runner retries only a failed service refresh by itself. A person who repaired the other steps
 * confirms the repair here, with the reason; the close then checks the landed revision and the
 * checks of the task as it always does (SRQ-RAT-186).
 */
export function deliveryConfirmationRefusal(
  task: Task, reason: string, sessionId: string, nowMs: number,
): string | undefined {
  if (isTerminalStatus(task.status)) {
    return `Task ${task.id} is ${task.status}: only an unfinished task can be confirmed.`
  }
  const fence = checkFence(task, { sessionId }, nowMs)
  if (fence) return fence
  const delivery = task.delivery
  if (delivery?.next !== "activate") {
    return `Task ${task.id} waits for the delivery step "${delivery?.next ?? "none"}": only a landed task ` +
      `that waits for "activate" can be confirmed.`
  }
  if (!reason.trim()) return "Name the repair of the post-landing steps: --reason \"<what was repaired>\"."
  if (!delivery.landedSha || verifiedRevision(task) !== delivery.landedSha) {
    return `Cannot confirm the landed commit ${delivery.landedSha ?? "(none)"} on main: ` +
      "a confirmation needs the landed commit on the local main."
  }
  return undefined
}

/** The task after the confirmation: the delivery moves to `close`, and a note keeps who confirmed it and why. */
export function confirmDelivery(task: Task, reason: string, sessionId: string, at: string): Task {
  const { retryRefresh: _retryRefresh, ...delivery } = task.delivery ?? { next: "activate", branch: "", worktree: "" }
  const note: TaskNote = {
    at,
    kind: "info",
    text: `The post-landing steps of ${delivery.landedSha} were repaired and confirmed by hand in the session ` +
      `${sessionId}: ${reason.trim()}`,
  }
  return {
    ...task,
    delivery: { ...delivery, next: "close" },
    notes: appendNote(task.notes, note),
    updatedAt: at,
  }
}
