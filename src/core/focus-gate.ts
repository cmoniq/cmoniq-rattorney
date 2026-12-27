import {
  formatFocusMenu,
  type AbilityCatalog,
  type WorkFocus,
} from "@cmoniq/cmoniq-ide-adapter"
import { isRequestInProgress, type MessageRecord } from "./model.js"
import type { FocusUnloadReason, TaskFocusLock } from "./task-focus.js"

/**
 * Pure write-time focus gate and refusal/reminder builders (SRQ-RAT-175).
 *
 * Enforces focus only at write time on real work boundaries (unfocused open request, request
 * rollover after closing focused requests, or claiming a non-taskFocus task), leaving reads,
 * requirement lookups, and pure chat turns ungated while treating active SRQ-RAT-182 task-focus
 * locks as fresh.
 */

/** Outcome of evaluating whether a detected write has a valid session focus. */
export type FocusGateVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly kind: "missing" | "stale"
      readonly reason: string
    }

/** Pure inputs to the write-time session focus gate. */
export interface FocusWriteGateInput {
  /** Whether request-contract gating is active (`features.requests !== false`). */
  readonly enabled: boolean
  /** Machine ability catalog (`abilities.json`); undefined disables the gate cleanly. */
  readonly catalog: AbilityCatalog | undefined
  /** Open in-progress request ids on the governing message. */
  readonly openRequestIds: readonly string[]
  /** Recorded session focus from the work-focus state directory, if any. */
  readonly focus: WorkFocus | undefined
  /** Active SRQ-RAT-182 task-focus lower-bound lock, if any. */
  readonly taskFocusLock: TaskFocusLock | undefined
  /** Conversation session id named in actionable refusals. */
  readonly sessionId: string
  /** Optional record of the task/step transition that unloaded the session focus. */
  readonly unloadReason?: FocusUnloadReason
}

/** Open in-progress request ids on a governing message record. */
export function openInProgressRequestIds(record: MessageRecord | undefined): string[] {
  if (!record) return []
  return record.requests.filter(isRequestInProgress).map((request) => request.id)
}

/**
 * Evaluate whether a detected write satisfies the session focus boundary (SRQ-RAT-175).
 *
 * Allows immediately when request contracts are disabled, no ability catalog exists, the session
 * has no open in-progress requests (chat/read-only), or an active `taskFocus` lower-bound lock
 * holds. Otherwise requires a recorded focus naming at least one open request of the session.
 */
export function evaluateFocusWriteGate(input: FocusWriteGateInput): FocusGateVerdict {
  if (!input.enabled || !input.catalog || input.openRequestIds.length === 0) {
    return { allowed: true }
  }
  if (input.taskFocusLock !== undefined) {
    return { allowed: true }
  }
  if (!input.focus || input.focus.requests.length === 0) {
    return {
      allowed: false,
      kind: "missing",
      reason: buildFocusRefusal("missing", input.sessionId, input.openRequestIds, input.catalog, input.unloadReason),
    }
  }
  const openSet = new Set(input.openRequestIds)
  const coversOpen = input.focus.requests.some((id) => openSet.has(id))
  if (!coversOpen) {
    return {
      allowed: false,
      kind: "stale",
      reason: buildFocusRefusal("stale", input.sessionId, input.openRequestIds, input.catalog),
    }
  }
  return { allowed: true }
}

/** Format a specific refusal headline when focus was automatically unloaded by a task transition. */
function unloadHeadline(reason: FocusUnloadReason): string {
  const taskRef = `${reason.shortId} (${reason.taskId})`
  const stepRef =
    reason.stepIndex !== undefined && reason.stepLabel
      ? `focus step #${reason.stepIndex} (${reason.stepLabel}) on task ${taskRef}`
      : `task ${taskRef}`
  switch (reason.kind) {
    case "step-concluded":
      return `REFUSED: session focus was unloaded when ${stepRef} was concluded.`
    case "step-skipped":
      return `REFUSED: session focus was unloaded when ${stepRef} was skipped.`
    case "task-claimed":
      return `REFUSED: session focus was unloaded when task ${taskRef} was claimed without an active focus step.`
    case "task-released":
      return `REFUSED: session focus was unloaded when ${stepRef} was released.`
    case "task-closed":
      return `REFUSED: session focus was unloaded when ${stepRef} was closed.`
  }
}

/** Actionable refusal naming `focus_work`, session id, open requests, and the compact catalog menu. */
export function buildFocusRefusal(
  kind: "missing" | "stale",
  sessionId: string,
  openRequestIds: readonly string[],
  catalog: AbilityCatalog,
  unloadReason?: FocusUnloadReason,
): string {
  const headline =
    kind === "missing"
      ? unloadReason
        ? unloadHeadline(unloadReason)
        : "REFUSED: session focus is missing before writing."
      : "REFUSED: session focus is stale (every request it served is closed or superseded by new open requests)."
  const reqs = openRequestIds.join(", ")
  const menu = formatFocusMenu(catalog)
  return [
    headline,
    `Call focus_work({ session: "${sessionId}", profile: "<profile>" }) (or abilities: ["domain:..."] or none: true for trivial edits) to cover open request(s): ${reqs}.`,
    menu,
  ].join("\n")
}

/** Compact one-line reminder appended to readings that open requests without setting a focus. */
export function buildFocusReadingReminder(catalog: AbilityCatalog): string {
  return `Focus reminder: before editing, call focus_work (or pass focus on read_request). ${formatFocusMenu(catalog)}`
}
