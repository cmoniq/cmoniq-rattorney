import { parseBlockedPaths } from "./blocked-paths.js"
import type { InputViolation } from "./input-patterns.js"
import { hasAwaitingQuestions, questionsOfRequest, type MessageRecord } from "./model.js"
import { parseNoReplyDefault, type NoReplyDefault } from "./no-reply-default.js"
import { recordAskedQuestion } from "./questions.js"
import type { ChangeRecord } from "./request-validation.js"
import { REQUEST_OPEN, REQUEST_UNCONFIRMED } from "./states.js"
import { findTargetRecord } from "./target-record.js"
import type { Store } from "../store/types.js"

/** Record one or more blocking clarification questions awaiting user answer on a request. */
export async function recordQuestionOf(params: {
  store: Store
  changeRecord: ChangeRecord
  session: string
  question?: string
  questions?: string[]
  requestId?: string
  blockedPaths?: unknown
  onNoReply?: unknown
}): Promise<{
  ok: boolean
  message: string
  record?: MessageRecord
  questions?: string[]
  blockedPaths?: string[]
  requestId?: string
  violations?: InputViolation[]
}> {
  const incoming: string[] = []
  if (Array.isArray(params.questions)) {
    for (const q of params.questions) {
      if (typeof q === "string" && q.trim()) incoming.push(q.trim())
    }
  }
  if (typeof params.question === "string" && params.question.trim()) incoming.push(params.question.trim())
  if (incoming.length === 0) return { ok: false, message: "At least one clarification question is required." }

  const parsedPaths = parseBlockedPaths(params.blockedPaths, "blockedPaths")
  if (!parsedPaths.ok) {
    return {
      ok: false,
      message: `Clarification rejected: ${parsedPaths.message}`,
      violations: parsedPaths.violations,
    }
  }

  let noReplyDefault: NoReplyDefault | undefined
  if (params.onNoReply !== undefined) {
    const parsed = parseNoReplyDefault(params.onNoReply, new Date().toISOString())
    if (!parsed.ok) return { ok: false, message: `Clarification rejected: ${parsed.message}` }
    noReplyDefault = parsed.value
  }

  const lookup = { session: params.session, requestId: params.requestId, purpose: "clarification" as const }
  const found = await findTargetRecord(params.store, lookup)
  if (!found.record) return { ok: false, message: found.missing }
  const record = found.record

  let failure: string | undefined
  let merged: string[] = []
  let activePaths: string[] | undefined
  let targetId = ""
  const requestedId = found.requestId
  const saved = await params.changeRecord(record.id, (fresh) => {
    const target = requestedId
      ? fresh.requests.find((r) => r.id === requestedId)
      : fresh.requests.find((r) => !hasAwaitingQuestions(r)) ?? fresh.requests[0]
    if (!target) {
      failure = requestedId ? `No request with id ${requestedId} in ${fresh.id}.` : `No request is on record in ${fresh.id}.`
      return false
    }
    const askedAt = new Date().toISOString()
    // Inherit declared ambiguity.blockedPaths only when transitioning an unasked scoped blocking
    // ambiguity into its first clarifying question without an explicit override.
    const inheritedPaths =
      params.blockedPaths === undefined &&
      !hasAwaitingQuestions(target) &&
      target.reading?.ambiguity?.verdict === "blocking" &&
      target.reading.ambiguity.blockedPaths &&
      target.reading.ambiguity.blockedPaths.length > 0
        ? target.reading.ambiguity.blockedPaths
        : undefined
    const effectivePaths = parsedPaths.paths ?? inheritedPaths
    for (const q of incoming) recordAskedQuestion(target, q, askedAt, effectivePaths)
    if (noReplyDefault) target.noReplyDefault = noReplyDefault
    if (target.state === REQUEST_UNCONFIRMED) target.state = REQUEST_OPEN
    merged = questionsOfRequest(target)
    activePaths = target.blockedPaths ? [...target.blockedPaths] : undefined
    targetId = target.id
    return true
  })
  if (failure || !saved) return { ok: false, message: failure ?? `The record ${record.id} is gone.` }
  const scopeNote = activePaths && activePaths.length > 0 ? `, blockedPaths=${activePaths.join(",")}` : ""
  return {
    ok: true,
    message: `${merged.length} clarification question(s) recorded on ${targetId} (state=${saved.state}${scopeNote}).`,
    record: saved,
    questions: merged,
    ...(activePaths ? { blockedPaths: activePaths } : {}),
    requestId: targetId,
  }
}
