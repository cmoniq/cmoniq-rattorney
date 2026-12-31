import { activeBlockedPathsOfRequest } from "./blocked-paths.js"
import {
  hasAwaitingQuestions,
  isJudgementNeeded,
  isRequestInProgress,
  phaseOfRequest,
  questionsOfRequest,
  type MessageRecord,
  type RequestEntry,
  type RequestHold,
} from "./model.js"
import type { NoReplyDefault } from "./no-reply-default.js"
import { askedQuestionsOf } from "./questions.js"
import type { Store } from "../store/types.js"

/** One request in flight, as the open view shows it. */
export interface OpenRequestView {
  id: string
  session: string
  recordId: string
  received: string
  state: string
  phase: string
  title?: string
  "requested-action"?: string
  "expected-result"?: string
  awaiting?: string[]
  /** Active repo-relative `blockedPaths` scope while this request has open blocking questions or a blocking ambiguity (`SRQ-RAT-052`). */
  blockedPaths?: string[]
  /** The questions of the request, in the order they were asked. */
  asked?: string[]
  /** The request waits for the judgement of the developer (D13). */
  judgementNeeded?: boolean
  /** Operations held back pending an explicit developer answer (`SRQ-RAT-226`). */
  holds?: RequestHold[]
  /** Opt-in passive dead-man switch armed on this request (`SRQ-RAT-217`). */
  noReplyDefault?: NoReplyDefault
}

/** The records of one session, the newest last. */
export async function viewSessionOf(store: Store, session: string): Promise<MessageRecord[]> {
  return await store.listMessagesBySession(session)
}

/**
 * The continuation chain of a request across messages and sessions.
 *
 * The chain is walked in both directions: backwards to the request the chain starts at, and
 * forwards through the requests that continue it, in the order they happened.
 */
export async function viewThreadOf(
  store: Store,
  requestId: string,
): Promise<Array<{ recordId: string; session: string; request: RequestEntry }>> {
  const all = await store.listAllMessages()
  const index = new Map<string, { record: MessageRecord; request: RequestEntry }>()
  for (const record of all) {
    for (const req of record.requests) {
      index.set(req.id, { record, request: req })
    }
  }
  const start = index.get(requestId)
  if (start === undefined) return []

  let rootId = requestId
  const visited = new Set<string>([rootId])
  while (true) {
    const parentId = index.get(rootId)?.request.continues
    // The recorded continuations can form a cycle, so the walk stops at a parent it has already seen.
    if (parentId === undefined || visited.has(parentId) || !index.has(parentId)) break
    visited.add(parentId)
    rootId = parentId
  }

  const chain: Array<{ recordId: string; session: string; request: RequestEntry }> = []
  const queue = [rootId]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const id = queue.shift()!
    // Several continuations can lead to the same request, so the chain holds every request once.
    if (seen.has(id)) continue
    seen.add(id)
    const item = index.get(id)
    if (item === undefined) continue
    chain.push({ recordId: item.record.id, session: item.record.session, request: item.request })
    for (const [candidateId, candidate] of index.entries()) {
      if (candidate.request.continues === id && !seen.has(candidateId)) {
        queue.push(candidateId)
      }
    }
  }
  return chain
}

/** The requests that are in flight - neither validated nor decided. */
export async function viewOpenOf(store: Store, session?: string): Promise<OpenRequestView[]> {
  const records =
    session !== undefined
      ? await store.listMessagesBySession(session)
      : await store.listAllMessages({ openOnly: true })
  const out: OpenRequestView[] = []
  for (const record of records) {
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      const asked = askedQuestionsOf(req)
      const blockedPaths = activeBlockedPathsOfRequest(req)
      const reading = req.reading
      out.push({
        id: req.id,
        session: record.session,
        recordId: record.id,
        received: record.received,
        state: req.state,
        phase: phaseOfRequest(req, record),
        ...(reading?.title !== undefined ? { title: reading.title } : {}),
        ...(reading?.["requested-action"] !== undefined ? { "requested-action": reading["requested-action"] } : {}),
        ...(reading?.["expected-result"] !== undefined ? { "expected-result": reading["expected-result"] } : {}),
        ...(hasAwaitingQuestions(req) ? { awaiting: questionsOfRequest(req) } : {}),
        ...(blockedPaths ? { blockedPaths } : {}),
        ...(asked.length > 0 ? { asked: asked.map((q) => q.question) } : {}),
        ...(isJudgementNeeded(req) ? { judgementNeeded: true } : {}),
        ...(req.holds && req.holds.length > 0 ? { holds: req.holds } : {}),
        ...(req.noReplyDefault ? { noReplyDefault: req.noReplyDefault } : {}),
      })
    }
  }
  return out
}
