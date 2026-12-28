import {
  hasAwaitingQuestions,
  isJudgementNeeded,
  verdictOfRequest,
  type Decision,
  type MessageRecord,
  type RequestEntry,
} from "./model.js"
import { REQUEST_ACCEPTED } from "./states.js"
import { governingOf } from "./target-record.js"

/**
 * The decisions that the facts of a session draw.
 *
 * Two facts carry a decision: the reading of a later message and the commit of the agent.
 * The reading accepts the requests that wait for it, and the commit accepts the request it
 * belongs to - but the commit of the agent is never the decision of Simon (D13).
 */

/**
 * Accept the requests of an earlier message that the reading of a later message decides.
 *
 * A request without a decision and without an open blocking question or unclarified blocking
 * ambiguity is accepted. A request that waits for the judgement of Simon is carried, never
 * accepted automatically (SRQ-RAT-126); every other eligible request is accepted as
 * unmentioned. A request with an open blocking question or unasked blocking ambiguity waits:
 * it needs the answer or explicit decision of Simon, never silent auto-acceptance (D30).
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
    // A request that waits for the judgement of Simon is carried, never accepted (SRQ-RAT-126).
    if (isJudgementNeeded(request)) continue
    recordDecision(request, { request: request.id, kind: REQUEST_ACCEPTED, at, reason: "unmentioned" })
    accepted.push(request.id)
  }
  return accepted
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
  /** The decision the commit makes - empty when the request waits for the judgement of Simon. */
  readonly decision?: Decision
}

/**
 * Read the conclusion of a commit out of a record.
 *
 * The commit of the agent is not the decision of Simon (D13): a request that waits for his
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
