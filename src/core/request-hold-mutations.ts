import type { Store } from "../store/types.js"
import { describeViolations, trimAround, violationOf, type InputViolation } from "./input-patterns.js"
import { isRequestInProgress, type MessageRecord } from "./model.js"
import {
  HOLD_ANSWER_RULE,
  HOLD_OPERATION_RULE,
  HOLD_PROVENANCE_RULE,
  LIFT_HOLD_REQUEST_RULE,
  normalizeHoldOperation,
  type RequestHold,
  type RequestHoldSource,
} from "./request-hold-model.js"
import { findRequestHoldMatch, messageHoldSourceOf } from "./request-hold-reading.js"
import { checkAddHoldKeys, checkLiftHoldKeys, validateHoldAnswer, validateHoldOperation } from "./request-hold-rules.js"
import { governingOf, resolveRequestRecord } from "./target-record.js"
import { findDecisionNoteByApprovalId } from "./task-notes.js"
import { resolveTaskId } from "./task-short-id.js"
import type { Task } from "./work-model.js"

export interface AddRequestHoldParams {
  readonly session: string
  readonly requestId?: string
  readonly operation: unknown
  readonly rawArgs?: Record<string, unknown>
}

export interface AddRequestHoldResult {
  readonly ok: boolean
  readonly message: string
  readonly record?: MessageRecord
  readonly requestId?: string
  readonly hold?: RequestHold
  readonly violations?: readonly InputViolation[]
}

export interface LiftRequestHoldParams {
  readonly session: string
  readonly requestId: unknown
  readonly operation: unknown
  readonly answer: unknown
  readonly messageId?: unknown
  readonly approvalId?: unknown
  readonly taskId?: unknown
  readonly rawArgs?: Record<string, unknown>
}

export interface LiftRequestHoldResult {
  readonly ok: boolean
  readonly message: string
  readonly record?: MessageRecord
  readonly requestId?: string
  readonly hold?: RequestHold
  readonly violations?: readonly InputViolation[]
}

type ChangeRecordFn = (
  recordId: string,
  mutate: (fresh: MessageRecord) => boolean,
) => Promise<MessageRecord | undefined>

/** Resolve a task document by full or short task id, returning `undefined` when absent. */
export async function lookupTaskById(store: Store, rawTaskId: string): Promise<Task | undefined> {
  const trimmed = trimAround(rawTaskId)
  if (!trimmed) return undefined
  const direct = await store.getTask(trimmed)
  if (direct) return direct.value
  try {
    const resolvedId = await resolveTaskId(store, trimmed)
    const found = await store.getTask(resolvedId)
    return found?.value
  } catch {
    return undefined
  }
}

/** Record an `open` request hold on an existing request (or the single open request of the governing message). */
export async function addRequestHold(
  deps: { readonly store: Store; readonly changeRecord: ChangeRecordFn },
  params: AddRequestHoldParams,
): Promise<AddRequestHoldResult> {
  const violations: InputViolation[] = []
  if (params.rawArgs) violations.push(...checkAddHoldKeys(params.rawArgs))
  const opCheck = validateHoldOperation(params.operation, "operation", HOLD_OPERATION_RULE)
  if (!opCheck.ok) violations.push(opCheck.violation)
  if (params.requestId !== undefined && typeof params.requestId !== "string") {
    violations.push({
      ...violationOf(LIFT_HOLD_REQUEST_RULE, JSON.stringify(params.requestId), "request must be a string"),
      field: "request",
    })
  }
  if (violations.length > 0) {
    return {
      ok: false,
      message: `Hold rejected: ${violations.length} value(s) break the input specification.\n${describeViolations(violations)}`,
      violations,
    }
  }

  const operation = (opCheck as { readonly ok: true; readonly value: string }).value
  const normalizedOp = normalizeHoldOperation(operation)
  let record: MessageRecord | undefined
  let targetRequestId: string | undefined
  const explicitRequestId = typeof params.requestId === "string" ? trimAround(params.requestId) : ""
  if (explicitRequestId) {
    const resolved = await resolveRequestRecord(deps.store, explicitRequestId)
    if (!resolved) {
      const missing = [
        {
          ...violationOf(LIFT_HOLD_REQUEST_RULE, explicitRequestId, `no request with id "${explicitRequestId}" exists; pass an id from list_open_requests`),
          field: "request",
        },
      ]
      return { ok: false, message: `Hold rejected: unknown request "${explicitRequestId}".\n${describeViolations(missing)}`, violations: missing }
    }
    record = resolved.record
    targetRequestId = resolved.requestId
  } else {
    const governing = governingOf(await deps.store.listMessagesBySession(params.session))
    if (!governing) {
      return { ok: false, message: `Hold rejected: no governing message for session "${params.session}". Pass "request" explicitly or record a reading first.` }
    }
    const openRequests = governing.requests.filter(isRequestInProgress)
    if (openRequests.length === 0) {
      return { ok: false, message: `Hold rejected: the governing message (${governing.id}) has no open request. Pass "request" explicitly to target a specific request.` }
    }
    if (openRequests.length > 1) {
      return {
        ok: false,
        message: `Hold rejected: the governing message (${governing.id}) has ${openRequests.length} open requests (${openRequests.map((r) => r.id).join(", ")}). Pass "request" explicitly to choose one.`,
      }
    }
    record = governing
    targetRequestId = openRequests[0]!.id
  }

  let duplicateViolation: InputViolation | undefined
  let createdHold: RequestHold | undefined
  let missingMessage: string | undefined
  const createdAt = new Date().toISOString()

  const saved = await deps.changeRecord(record.id, (fresh) => {
    const target = fresh.requests.find((r) => r.id === targetRequestId)
    if (!target) {
      missingMessage = `No request with id ${targetRequestId} in ${fresh.id}.`
      return false
    }
    const existingOpen = (target.holds ?? []).find(
      (h) => h.state === "open" && normalizeHoldOperation(h.operation) === normalizedOp,
    )
    if (existingOpen) {
      duplicateViolation = {
        ...violationOf(HOLD_OPERATION_RULE, operation, `duplicates open hold "${existingOpen.operation}" on ${target.id}; lift the existing hold first or name a distinct operation`),
        field: "operation",
      }
      return false
    }
    createdHold = { operation, state: "open", createdAt }
    target.holds = [...(target.holds ?? []), createdHold]
    return true
  })

  if (duplicateViolation) {
    return { ok: false, message: `Hold rejected: duplicate open hold.\n${describeViolations([duplicateViolation])}`, violations: [duplicateViolation] }
  }
  if (missingMessage || !saved || !createdHold) {
    return { ok: false, message: missingMessage ?? `Hold rejected: the record ${record.id} is gone.` }
  }
  return {
    ok: true,
    message: `Open hold "${createdHold.operation}" recorded on ${targetRequestId} — recorded fact; do not execute a held operation until an explicit developer answer lifts the hold.`,
    record: saved,
    requestId: targetRequestId,
    hold: createdHold,
  }
}

async function resolveLiftProvenance(
  store: Store,
  params: LiftRequestHoldParams,
  targetRequestId: string,
  linkedTaskId: string | undefined,
): Promise<{ readonly ok: true; readonly source: RequestHoldSource } | { readonly ok: false; readonly message: string; readonly violations: readonly InputViolation[] }> {
  if (typeof params.messageId === "string" && trimAround(params.messageId).length > 0) {
    const messageId = trimAround(params.messageId)
    const storedMsg = await store.getMessage(messageId)
    if (!storedMsg) {
      const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, messageId, `no stored message with id "${messageId}" exists`), field: "messageId" }]
      return { ok: false, message: `Hold lift rejected: unknown provenance message.\n${describeViolations(bad)}`, violations: bad }
    }
    if (storedMsg.value.origin === "program") {
      const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, messageId, 'message has origin "program" and cannot lift a request hold'), field: "messageId" }]
      return { ok: false, message: `Hold lift rejected: program-origin message cannot lift a hold.\n${describeViolations(bad)}`, violations: bad }
    }
    return { ok: true, source: messageHoldSourceOf(storedMsg.value) }
  }

  if (typeof params.approvalId === "string" && trimAround(params.approvalId).length > 0) {
    const approvalId = trimAround(params.approvalId)
    const candidateTaskId =
      typeof params.taskId === "string" && trimAround(params.taskId).length > 0
        ? trimAround(params.taskId)
        : linkedTaskId?.trim() ?? ""
    if (!candidateTaskId) {
      const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, approvalId, `approvalId requires taskId (request ${targetRequestId} is not linked to a task)`), field: "taskId" }]
      return { ok: false, message: `Hold lift rejected: missing task for decision approval.\n${describeViolations(bad)}`, violations: bad }
    }
    const task = await lookupTaskById(store, candidateTaskId)
    if (!task) {
      const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, candidateTaskId, `no task "${candidateTaskId}" exists`), field: "taskId" }]
      return { ok: false, message: `Hold lift rejected: unknown task "${candidateTaskId}".\n${describeViolations(bad)}`, violations: bad }
    }
    const note = findDecisionNoteByApprovalId(task.notes, approvalId)
    if (!note) {
      const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, approvalId, `no recorded decision note with approvalId "${approvalId}" on task ${task.id}`), field: "approvalId" }]
      return { ok: false, message: `Hold lift rejected: unknown decision approval.\n${describeViolations(bad)}`, violations: bad }
    }
    return { ok: true, source: { kind: "decision", approvalId: note.approvalId ?? approvalId, taskId: task.id } }
  }

  const governing = governingOf(await store.listMessagesBySession(params.session))
  if (!governing) {
    const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, params.session, `session "${params.session}" has no governing message; pass messageId or approvalId`), field: "messageId" }]
    return { ok: false, message: `Hold lift rejected: no governing message for provenance.\n${describeViolations(bad)}`, violations: bad }
  }
  if (governing.origin === "program") {
    const bad = [{ ...violationOf(HOLD_PROVENANCE_RULE, governing.id, 'governing message has origin "program" and cannot lift a request hold'), field: "messageId" }]
    return { ok: false, message: `Hold lift rejected: program-origin message cannot lift a hold.\n${describeViolations(bad)}`, violations: bad }
  }
  return { ok: true, source: messageHoldSourceOf(governing) }
}

/** Lift an `open` request hold on any request (cross-session allowed) with verified provenance (`SRQ-RAT-226`). */
export async function liftRequestHold(
  deps: { readonly store: Store; readonly changeRecord: ChangeRecordFn },
  params: LiftRequestHoldParams,
): Promise<LiftRequestHoldResult> {
  const violations: InputViolation[] = []
  if (params.rawArgs) violations.push(...checkLiftHoldKeys(params.rawArgs))

  const rawRequest = typeof params.requestId === "string" ? trimAround(params.requestId) : ""
  if (typeof params.requestId !== "string" || rawRequest.length === 0) {
    violations.push({
      ...violationOf(LIFT_HOLD_REQUEST_RULE, params.requestId === undefined ? "(missing)" : String(params.requestId), params.requestId === undefined ? "request is required" : "request is empty"),
      field: "request",
    })
  }
  const opCheck = validateHoldOperation(params.operation, "operation", HOLD_OPERATION_RULE)
  if (!opCheck.ok) violations.push(opCheck.violation)
  const answerCheck = validateHoldAnswer(params.answer, "answer", HOLD_ANSWER_RULE)
  if (!answerCheck.ok) violations.push(answerCheck.violation)

  const hasMessageId = params.messageId !== undefined && params.messageId !== ""
  const hasApprovalId = params.approvalId !== undefined && params.approvalId !== ""
  if (params.messageId !== undefined && typeof params.messageId !== "string") {
    violations.push({ ...violationOf(HOLD_PROVENANCE_RULE, JSON.stringify(params.messageId), "messageId must be a string"), field: "messageId" })
  }
  if (params.approvalId !== undefined && typeof params.approvalId !== "string") {
    violations.push({ ...violationOf(HOLD_PROVENANCE_RULE, JSON.stringify(params.approvalId), "approvalId must be a string"), field: "approvalId" })
  }
  if (params.taskId !== undefined && typeof params.taskId !== "string") {
    violations.push({ ...violationOf(HOLD_PROVENANCE_RULE, JSON.stringify(params.taskId), "taskId must be a string"), field: "taskId" })
  }
  if (hasMessageId && hasApprovalId) {
    violations.push({
      ...violationOf(HOLD_PROVENANCE_RULE, `messageId=${String(params.messageId)}, approvalId=${String(params.approvalId)}`, "pass either messageId or approvalId, never both"),
      field: "messageId",
    })
  }
  if (violations.length > 0) {
    return {
      ok: false,
      message: `Hold lift rejected: ${violations.length} value(s) break the input specification.\n${describeViolations(violations)}`,
      violations,
    }
  }

  const operation = (opCheck as { readonly ok: true; readonly value: string }).value
  const normalizedOp = normalizeHoldOperation(operation)
  const answer = (answerCheck as { readonly ok: true; readonly value: string }).value
  const resolved = await resolveRequestRecord(deps.store, rawRequest)
  if (!resolved) {
    const missing = [{ ...violationOf(LIFT_HOLD_REQUEST_RULE, rawRequest, `no request with id "${rawRequest}" exists; inspect holds with \`rattorney request hold list\``), field: "request" }]
    return { ok: false, message: `Hold lift rejected: unknown request "${rawRequest}".\n${describeViolations(missing)}`, violations: missing }
  }
  const targetRequest = resolved.record.requests.find((r) => r.id === resolved.requestId)
  if (!targetRequest) {
    return { ok: false, message: `Hold lift rejected: request "${resolved.requestId}" was not found in ${resolved.record.id}.` }
  }

  const preMatch = findRequestHoldMatch(targetRequest, normalizedOp)
  if (preMatch.kind === "lifted") {
    const already = [{ ...violationOf(HOLD_OPERATION_RULE, operation, `hold "${preMatch.hold.operation}" on ${resolved.requestId} is already in state "lifted"`), field: "operation" }]
    return { ok: false, message: `Hold lift rejected: hold is already lifted.\n${describeViolations(already)}`, violations: already }
  }
  if (preMatch.kind === "missing") {
    const openOps = (targetRequest.holds ?? []).filter((h) => h.state === "open").map((h) => `"${h.operation}"`)
    const hint = openOps.length > 0 ? `open holds on ${resolved.requestId}: ${openOps.join(", ")}` : `${resolved.requestId} has no open holds`
    const missing = [{ ...violationOf(HOLD_OPERATION_RULE, operation, `no matching request hold on ${resolved.requestId} (${hint})`), field: "operation" }]
    return { ok: false, message: `Hold lift rejected: no matching hold.\n${describeViolations(missing)}`, violations: missing }
  }

  const prov = await resolveLiftProvenance(deps.store, params, resolved.requestId, targetRequest.reading?.taskId)
  if (!prov.ok) return prov

  const liftedAt = new Date().toISOString()
  let liftedHold: RequestHold | undefined
  let conflictMsg: string | undefined
  const saved = await deps.changeRecord(resolved.record.id, (fresh) => {
    const target = fresh.requests.find((r) => r.id === resolved.requestId)
    if (!target?.holds) {
      conflictMsg = `Request ${resolved.requestId} has no holds.`
      return false
    }
    const match = findRequestHoldMatch(target, normalizedOp)
    if (match.kind !== "open") {
      conflictMsg = match.kind === "lifted"
        ? `Hold "${match.hold.operation}" on ${resolved.requestId} is already in state "lifted".`
        : `No matching open hold "${operation}" on ${resolved.requestId}.`
      return false
    }
    liftedHold = { operation: match.hold.operation, state: "lifted", createdAt: match.hold.createdAt, answer, source: prov.source, liftedAt }
    target.holds = target.holds.map((existing, idx) => (idx === match.index ? liftedHold! : existing))
    return true
  })

  if (conflictMsg || !saved || !liftedHold) {
    return { ok: false, message: conflictMsg ?? `Hold lift rejected: the record ${resolved.record.id} is gone.` }
  }
  const sourceLabel = prov.source.kind === "message" ? `message:${prov.source.messageId}` : `decision:${prov.source.approvalId}@${prov.source.taskId}`
  return {
    ok: true,
    message: `Lifted hold "${liftedHold.operation}" on ${resolved.requestId} (source=${sourceLabel}).`,
    record: saved,
    requestId: resolved.requestId,
    hold: liftedHold,
  }
}
