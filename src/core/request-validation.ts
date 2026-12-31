import {
  normalizeValidationVerdict,
  type AnyValidationVerdict,
  type MessageRecord,
  type RequestEntry,
  type Validation,
} from "./model.js"
import { parseNoReplyDefault, type NoReplyDefault } from "./no-reply-default.js"
import { REQUEST_ACCEPTED, REQUEST_OPEN } from "./states.js"
import { carriedRefusal } from "./request-decisions.js"
import { findTargetRecord } from "./target-record.js"
import { describeTaskStatus, type WorkLinker } from "./work-link.js"
import type { Store } from "../store/types.js"

/**
 * The validation of a request: the verdict of the agent with the evidence it observed.
 *
 * The validation is also the approval of a commit: it holds the tree and the paths of the
 * commit that follows, so the gate of the commit knows what the agent has seen.
 */

/** The change of a record, under the guard of the store. */
export type ChangeRecord = (
  recordId: string,
  mutate: (record: MessageRecord) => boolean,
) => Promise<MessageRecord | undefined>

/**
 * Record the validation of the agent for one request.
 *
 * The validation lands on the freshest record: the paths a parallel writer added stay on it.
 */
export async function recordValidation(params: {
  store: Store
  linker?: WorkLinker
  changeRecord: ChangeRecord
  session: string
  requestId?: string
  verdict: AnyValidationVerdict
  expectedResult?: string
  evidence?: string
  validatedTree?: string
  validatedPaths?: string[]
  onNoReply?: unknown
}): Promise<{ ok: boolean; message: string; record?: MessageRecord; requestId?: string }> {
  const normalized = normalizeValidationVerdict(params.verdict)
  if (!normalized) {
    return { ok: false, message: 'Verdict must be "completed" or "judgement-needed".' }
  }

  let noReplyDefault: NoReplyDefault | undefined
  if (params.onNoReply !== undefined) {
    if (normalized !== "judgement-needed") {
      return {
        ok: false,
        message: 'Validation rejected: "onNoReply" is only allowed when verdict is "judgement-needed".',
      }
    }
    const parsed = parseNoReplyDefault(params.onNoReply, new Date().toISOString())
    if (!parsed.ok) return { ok: false, message: `Validation rejected: ${parsed.message}` }
    noReplyDefault = parsed.value
  }

  const lookup = { session: params.session, requestId: params.requestId, purpose: "validation" as const }
  const found = await findTargetRecord(params.store, lookup)
  if (!found.record) return { ok: false, message: found.missing }
  const record = found.record
  const carriedStop = carriedRefusal(record, await params.store.listMessagesBySession(params.session))
  if (carriedStop) return { ok: false, message: carriedStop }

  const validation: Validation = {
    verdict: normalized,
    ...(params.expectedResult?.trim() ? { "expected-result": params.expectedResult.trim() } : {}),
    ...(params.evidence?.trim() ? { evidence: params.evidence.trim() } : {}),
    ...(params.validatedTree?.trim() ? { validatedTree: params.validatedTree.trim() } : {}),
    ...(params.validatedPaths && params.validatedPaths.length > 0 ? { validatedPaths: [...params.validatedPaths] } : {}),
  }

  let failure: string | undefined
  let target: RequestEntry | undefined
  const targetId = found.requestId
  const saved = await params.changeRecord(record.id, (fresh) => {
    const matched = targetId
      ? fresh.requests.find((r) => r.id === targetId)
      : fresh.requests.find((r) => !r.validation)
    if (!matched) {
      failure = targetId
        ? `No request with id ${targetId} found.`
        : "Every request of this record is already validated."
      return false
    }
    matched.validation = validation
    if (noReplyDefault) matched.noReplyDefault = noReplyDefault
    else if (normalized === "completed") delete matched.noReplyDefault
    // A judgement-needed validation leaves the request open until it has a decision (D13, SRQ-RAT-126).
    matched.state =
      matched.decision?.kind ?? (normalized === "judgement-needed" ? REQUEST_OPEN : REQUEST_ACCEPTED)
    target = matched
    return true
  })
  if (failure || !saved || !target) {
    return { ok: false, message: failure ?? `The record ${record.id} is gone.` }
  }
  // The task of the request keeps its lease alive and reports how far it is from closing.
  const hint = await workStatusHint(params.linker, target, params.session)
  return {
    ok: true,
    message: `Validation recorded on ${target.id} (state=${saved.state}).${hint ? ` ${hint}` : ""}`,
    record: saved,
    requestId: target.id,
  }
}

/**
 * Renew the lease of the task of a request and report its checklist.
 *
 * The hint tells the agent how far the task is from closing - the task itself stays open,
 * because one task often spans several requests and commits.
 */
async function workStatusHint(
  linker: WorkLinker | undefined,
  request: RequestEntry,
  session: string,
): Promise<string> {
  const taskId = request.reading?.taskId
  if (!taskId || !linker) return ""
  const task = await linker.getTask(taskId)
  if (!task || task.claim?.sessionId !== session) return ""
  await linker.heartbeat(task, session)
  return describeTaskStatus(task)
}
