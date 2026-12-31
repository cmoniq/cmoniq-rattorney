import {
  hasAwaitingQuestions,
  isJudgementNeeded,
  isRequestInProgress,
  verdictOfRequest,
  type Decision,
  type MessageRecord,
  type RequestEntry,
} from "./model.js"
import { REQUEST_ACCEPTED, REQUEST_SUPERSEDED } from "./states.js"
import { governingOf } from "./target-record.js"
import type { Store } from "../store/types.js"

/** Guarded record-mutation callback supplied by the request lifecycle. */
type ChangeRecord = (
  recordId: string,
  mutate: (record: MessageRecord) => boolean,
) => Promise<MessageRecord | undefined>

/**
 * The decisions that the facts of a session draw.
 *
 * Two facts carry a decision: the reading of a later message and the commit of the agent.
 * The reading accepts the requests that wait for it, and the commit accepts the request it
 * belongs to - but the commit of the agent is never the decision of the developer (D13).
 */

/**
 * Accept the requests of an earlier message that the reading of a later message decides.
 *
 * A request without a decision and without an open blocking question or unclarified blocking
 * ambiguity is accepted. A request that waits for the judgement of the developer is carried, never
 * accepted automatically (SRQ-RAT-126); every other eligible request is accepted as
 * unmentioned. A request with an open blocking question or unasked blocking ambiguity waits:
 * it needs the answer or explicit decision of the developer, never silent auto-acceptance (D30).
 *
 * The requests that the reading mentions itself are left alone - the caller knows them. The
 * ids of the requests it accepts are returned, so that the reading can mark each decision.
 */
export function acceptLaterReadings(
  record: MessageRecord,
  applied: readonly string[],
  at: string,
): string[] {
  const accepted: string[] = []
  for (const request of record.requests) {
    if (applied.includes(request.id)) continue
    if (request.decision) continue
    if (hasAwaitingQuestions(request)) continue
    // An unasked blocking ambiguity waits for clarification or explicit decision, never silent auto-acceptance.
    if (verdictOfRequest(request) === "blocking") continue
    // A request that waits for the judgement of the developer is carried, never accepted (SRQ-RAT-126).
    if (isJudgementNeeded(request)) continue
    recordDecision(request, { request: request.id, kind: REQUEST_ACCEPTED, at, reason: "unmentioned" })
    accepted.push(request.id)
  }
  return accepted
}

/**
 * Conclude an earlier blocked request of the same session when a later reading continues it.
 *
 * A request that is still in flight without a decision, is not waiting for the judgement of
 * the developer (SRQ-RAT-126), and is blocked by a blocking ambiguity or open clarifying question is
 * concluded as `superseded` with reason `"continued"`. Requests already decided explicitly in
 * the reading (`applied`) are left alone.
 */
export function supersedeContinuedBlocked(
  record: MessageRecord,
  requestId: string,
  applied: readonly string[],
  at: string,
): boolean {
  if (applied.includes(requestId)) return false
  const request = record.requests.find((r) => r.id === requestId)
  if (!request) return false
  if (!isRequestInProgress(request)) return false
  // A request that waits for the judgement of the developer is carried, never auto-superseded (SRQ-RAT-126).
  if (isJudgementNeeded(request)) return false
  if (verdictOfRequest(request) !== "blocking" && !hasAwaitingQuestions(request)) return false
  recordDecision(request, {
    request: request.id,
    kind: REQUEST_SUPERSEDED,
    at,
    reason: "continued",
  })
  return true
}

/** Apply explicit decisions from a reading to earlier requests in the same session. */
export async function applyExplicitDecisions(params: {
  store: Pick<Store, "findMessageByRequestId">
  changeRecord: ChangeRecord
  session: string
  decisions?: ReadonlyArray<{ readonly request?: string; readonly kind?: string }>
  at: string
}): Promise<string[]> {
  const applied: string[] = []
  for (const decision of params.decisions ?? []) {
    const id = decision.request?.trim()
    if (!id || (decision.kind !== "accepted" && decision.kind !== "superseded")) continue
    const targetRecord = await params.store.findMessageByRequestId(id)
    if (!targetRecord || targetRecord.session !== params.session) continue
    const targetReq = targetRecord.requests.find((r) => r.id === id)
    if (!targetReq) continue
    const kind = decision.kind
    const landed = await params.changeRecord(targetRecord.id, (fresh) => {
      const req = fresh.requests.find((r) => r.id === id)
      if (!req) return false
      recordDecision(req, { request: id, kind, at: params.at, reason: "mentioned" })
      return true
    })
    if (landed) applied.push(id)
  }
  return applied
}

/**
 * Conclude earlier blocked requests of the same session continued by a reading without an
 * explicit decision entry, before question resolution clears `awaiting`.
 */
export async function supersedeContinuedRequests(params: {
  store: Pick<Store, "findMessageByRequestId">
  changeRecord: ChangeRecord
  session: string
  currentRecordId: string
  requests?: ReadonlyArray<{ readonly continues?: string }>
  applied: readonly string[]
  at: string
}): Promise<string[]> {
  const continuedIds = new Set<string>()
  for (const rawReq of params.requests ?? []) {
    const id = rawReq.continues?.trim()
    if (!id || params.applied.includes(id) || continuedIds.has(id)) continue
    continuedIds.add(id)
  }
  const superseded: string[] = []
  for (const id of continuedIds) {
    const targetRecord = await params.store.findMessageByRequestId(id)
    if (!targetRecord || targetRecord.session !== params.session || targetRecord.id === params.currentRecordId) continue
    let changed = false
    await params.changeRecord(targetRecord.id, (fresh) => {
      changed = supersedeContinuedBlocked(fresh, id, params.applied, params.at)
      return changed
    })
    if (changed) superseded.push(id)
  }
  return superseded
}

/**
 * Record a decision on a request.
 *
 * Every decision of rattorney is recorded here and nowhere else: the output that records a
 * decision carries its landmark, and squirrelevant can only see a decision by that landmark. A
 * decision recorded past this function would be one that the context never learns of.
 */
export function recordDecision(request: RequestEntry, decision: Decision): void {
  request.decision = decision
  request.state = decision.kind
}

/** What a commit says about the request it belongs to. */
export interface CommitConclusion {
  /** The request the commit belongs to. */
  readonly request: RequestEntry
  /** The decision the commit makes - empty when the request waits for the judgement of the developer. */
  readonly decision?: Decision
}

/**
 * Read the conclusion of a commit out of a record.
 *
 * The commit of the agent is not the decision of the developer (D13): a request that waits for his
 * judgement keeps its place on the list of open requests - the commit is a fact about the
 * work and nothing more.
 */
export function readCommitConclusion(
  record: MessageRecord,
  requestId: string,
  commitSha: string,
  at: string,
): CommitConclusion | undefined {
  const request = record.requests.find((r) => r.id === requestId)
  if (!request || !request.validation) return undefined
  if (isJudgementNeeded(request)) return { request }
  return {
    request,
    decision: {
      request: request.id,
      kind: REQUEST_ACCEPTED,
      at,
      reason: "commit",
      commit: commitSha,
    },
  }
}

/** The judgement-needed requests of a session without a decision - what a governing message carries. */
export function undecidedJudgements(records: readonly MessageRecord[]): string[] {
  return records.flatMap((record) =>
    record.requests.filter((request) => isJudgementNeeded(request) && !request.decision).map((request) => request.id),
  )
}

/** The requests that a message carries and that still have no decision. */
function undecidedCarried(record: MessageRecord, records: readonly MessageRecord[]): string[] {
  const undecided = new Set(undecidedJudgements(records))
  return (record.carried ?? []).filter((id) => undecided.has(id))
}

/**
 * The refusal of a validation of a request of the governing message, while a request it
 * carries has no decision (SRQ-RAT-126); `undefined` when the validation may go ahead.
 */
export function carriedRefusal(record: MessageRecord, records: readonly MessageRecord[]): string | undefined {
  if (governingOf(records)?.id !== record.id) return undefined
  const undecided = undecidedCarried(record, records)
  if (undecided.length === 0) return undefined
  return (
    `Validation refused: the governing message carries judgement-needed request(s) without a decision: ${undecided.join(", ")}. ` +
    `Record the decision on each first, as the developer's message gives it - and ask the developer with a blocking question where it does not: ` +
    `rattorney request close --kind accepted|superseded --ids ${undecided.join(",")} (SRQ-RAT-126).`
  )
}

/** The note of the answer of a reading that names each request the governing message carries. */
export function carriedNote(record: MessageRecord, records: readonly MessageRecord[]): string {
  if (!record.carried?.length) return ""
  const undecided = new Set(undecidedCarried(record, records))
  const named = record.carried.map((id) => `${id} (${undecided.has(id) ? "no decision" : "decided"})`)
  return ` Carried judgement-needed request(s): ${named.join(", ")} - a request of this message is validated only once each has a decision (SRQ-RAT-126).`
}
