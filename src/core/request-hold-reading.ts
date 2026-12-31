import type { Store } from "../store/types.js"
import type { LiftHoldInput } from "./engine-inputs.js"
import { describeViolations, trimAround, violationOf, type InputViolation } from "./input-patterns.js"
import type { MessageRecord, RequestEntry } from "./model.js"
import {
  LIFT_HOLD_OPERATION_RULE,
  LIFT_HOLD_REQUEST_RULE,
  PROGRAM_ORIGIN_LIFT_HOLD_RULE,
  normalizeHoldOperation,
  type LiftedHoldSummary,
  type OpenHoldSummary,
  type PlannedHoldLift,
  type RequestHold,
  type RequestHoldSource,
} from "./request-hold-model.js"
import { resolveRequestRecord } from "./target-record.js"

/** Resolve a stored non-program message record into its verified provenance source. */
export function messageHoldSourceOf(record: MessageRecord): RequestHoldSource {
  return {
    kind: "message",
    messageId: record.id,
    session: record.session,
    origin: record.origin === "unknown" ? "unknown" : "user",
  }
}

/** Find an open hold matching `normalizedOp`, or distinguish already-lifted vs absent. */
export function findRequestHoldMatch(
  request: RequestEntry,
  normalizedOp: string,
):
  | { readonly kind: "open"; readonly index: number; readonly hold: RequestHold }
  | { readonly kind: "lifted"; readonly hold: RequestHold }
  | { readonly kind: "missing" } {
  const holds = request.holds ?? []
  const openIndex = holds.findIndex((hold) => hold.state === "open" && normalizeHoldOperation(hold.operation) === normalizedOp)
  if (openIndex >= 0) return { kind: "open", index: openIndex, hold: holds[openIndex]! }
  const lifted = holds.find((hold) => hold.state === "lifted" && normalizeHoldOperation(hold.operation) === normalizedOp)
  if (lifted) return { kind: "lifted", hold: lifted }
  return { kind: "missing" }
}

/** Pre-validate every `liftHolds[]` entry of a reading against the store before any mutation happens. */
export async function planReadingLiftHolds(
  store: Store,
  governingRecord: MessageRecord,
  liftHolds: readonly LiftHoldInput[] | undefined,
): Promise<
  | { readonly ok: true; readonly plans: readonly PlannedHoldLift[] }
  | { readonly ok: false; readonly message: string; readonly violations: readonly InputViolation[] }
> {
  if (!liftHolds || liftHolds.length === 0) return { ok: true, plans: [] }
  if (governingRecord.origin === "program") {
    const violations = [violationOf(PROGRAM_ORIGIN_LIFT_HOLD_RULE, JSON.stringify(liftHolds))]
    return {
      ok: false,
      message: `Reading rejected: ${violations.length} value(s) break the input specification.\n${describeViolations(violations)}`,
      violations,
    }
  }

  const violations: InputViolation[] = []
  const plans: PlannedHoldLift[] = []
  const seenTargets = new Set<string>()
  const source = messageHoldSourceOf(governingRecord)

  for (const [index, entry] of liftHolds.entries()) {
    const prefix = `liftHolds[${index}]`
    const rawRequest = trimAround(entry.request)
    const op = trimAround(entry.operation)
    const normalizedOp = normalizeHoldOperation(op)
    const answer = trimAround(entry.answer)

    const resolved = await resolveRequestRecord(store, rawRequest)
    if (!resolved) {
      violations.push({
        ...violationOf(LIFT_HOLD_REQUEST_RULE, rawRequest, `no request with id "${rawRequest}" exists; inspect open holds with \`rattorney request hold list\``),
        field: `${prefix}.request`,
      })
      continue
    }

    const targetRequest = resolved.record.requests.find((r) => r.id === resolved.requestId)
    if (!targetRequest) {
      violations.push({
        ...violationOf(LIFT_HOLD_REQUEST_RULE, rawRequest, `request "${resolved.requestId}" was not found in its message record`),
        field: `${prefix}.request`,
      })
      continue
    }

    const targetKey = `${resolved.requestId}\0${normalizedOp}`
    if (seenTargets.has(targetKey)) {
      violations.push({
        ...violationOf(LIFT_HOLD_OPERATION_RULE, op, `duplicate lift for "${op}" on ${resolved.requestId} in the same reading`),
        field: `${prefix}.operation`,
      })
      continue
    }

    const match = findRequestHoldMatch(targetRequest, normalizedOp)
    if (match.kind === "lifted") {
      violations.push({
        ...violationOf(LIFT_HOLD_OPERATION_RULE, op, `hold "${match.hold.operation}" on ${resolved.requestId} is already in state "lifted" (lifted at ${match.hold.liftedAt ?? "earlier"})`),
        field: `${prefix}.operation`,
      })
      continue
    }
    if (match.kind === "missing") {
      const openList = (targetRequest.holds ?? []).filter((h) => h.state === "open").map((h) => `"${h.operation}"`)
      const hint = openList.length > 0 ? `open holds on ${resolved.requestId}: ${openList.join(", ")}` : `${resolved.requestId} has no open holds`
      violations.push({
        ...violationOf(LIFT_HOLD_OPERATION_RULE, op, `no matching request hold on ${resolved.requestId} (${hint})`),
        field: `${prefix}.operation`,
      })
      continue
    }

    seenTargets.add(targetKey)
    plans.push({ recordId: resolved.record.id, requestId: resolved.requestId, normalizedOperation: normalizedOp, answer, source })
  }

  if (violations.length > 0) {
    return {
      ok: false,
      message: `Reading rejected: ${violations.length} value(s) break the input specification.\n${describeViolations(violations)}`,
      violations,
    }
  }
  return { ok: true, plans }
}

/** Apply pre-validated hold lifts onto their respective message records. */
export async function applyPlannedHoldLifts(
  changeRecord: (recordId: string, mutate: (fresh: MessageRecord) => boolean) => Promise<MessageRecord | undefined>,
  plans: readonly PlannedHoldLift[],
  liftedAt: string,
): Promise<LiftedHoldSummary[]> {
  const lifted: LiftedHoldSummary[] = []
  for (const plan of plans) {
    let summary: LiftedHoldSummary | undefined
    await changeRecord(plan.recordId, (fresh) => {
      const target = fresh.requests.find((r) => r.id === plan.requestId)
      if (!target?.holds) return false
      const match = findRequestHoldMatch(target, plan.normalizedOperation)
      if (match.kind !== "open") return false
      const nextHold: RequestHold = {
        operation: match.hold.operation,
        state: "lifted",
        createdAt: match.hold.createdAt,
        answer: plan.answer,
        source: plan.source,
        liftedAt,
      }
      target.holds = target.holds.map((existing, idx) => (idx === match.index ? nextHold : existing))
      const title = target.reading?.title?.trim() || undefined
      summary = {
        requestId: target.id,
        ...(title ? { title } : {}),
        operation: nextHold.operation,
        answer: plan.answer,
        source: plan.source,
        liftedAt,
      }
      return true
    })
    if (summary) lifted.push(summary)
  }
  return lifted
}

/** Human-readable reading-answer line listing open holds (`SRQ-RAT-226`). */
export function formatOpenHoldsReadingLine(openHolds: readonly OpenHoldSummary[]): string | undefined {
  if (openHolds.length === 0) return undefined
  const items = openHolds.map((hold) => `"${hold.operation}" (${hold.requestId})`).join(", ")
  return `Open hold(s): ${items} — recorded fact; do not execute a held operation until an explicit developer answer lifts the hold.`
}

/** Human-readable reading-answer line listing holds lifted in this reading (`SRQ-RAT-226`). */
export function formatLiftedHoldsReadingLine(liftedHolds: readonly LiftedHoldSummary[]): string | undefined {
  if (liftedHolds.length === 0) return undefined
  const items = liftedHolds
    .map((hold) => {
      const src =
        hold.source.kind === "message"
          ? `message:${hold.source.messageId}`
          : `decision:${hold.source.approvalId}@${hold.source.taskId}`
      return `"${hold.operation}" (${hold.requestId}, source=${src})`
    })
    .join(", ")
  return `Lifted hold(s): ${items}.`
}
