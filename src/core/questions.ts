import {
  questionsOfRequest,
  type AskedQuestion,
  type QuestionResolution,
  type RequestEntry,
} from "./model.js"

/**
 * The questions of a request, in the order they were asked.
 *
 * The questions of the older records have no history of their own: their open question is
 * the only one that is known, and it is the one the record shows.
 */
export function askedQuestionsOf(request: RequestEntry): AskedQuestion[] {
  if (request.questions && request.questions.length > 0) return request.questions
  return questionsOfRequest(request).map((question) => ({ question, askedAt: "" }))
}

/**
 * Write a question that the agent asked on a request.
 *
 * The question joins the open ones and the history: the order of the history is the order
 * in which the questions were asked, and an answered question keeps its place in it.
 */
export function recordAskedQuestion(request: RequestEntry, question: string, at: string): void {
  const open = questionsOfRequest(request)
  if (!open.includes(question)) open.push(question)
  request.awaiting = open
  const history = request.questions ? [...request.questions] : []
  if (!history.some((entry) => entry.question === question)) {
    history.push({ question, askedAt: at })
  }
  request.questions = history
}

/**
 * Write down the resolution of the open questions of a request.
 *
 * The resolution is the agent's record (D25): the question itself stays on the request,
 * only the way out of it is written down. It tells whether there was an open question.
 */
export function resolveOpenQuestions(
  request: RequestEntry,
  resolution: QuestionResolution,
  at: string,
): boolean {
  const open = questionsOfRequest(request)
  if (open.length === 0) return false
  const history = request.questions ? [...request.questions] : []
  for (const question of open) {
    const entry = history.find((item) => item.question === question && !item.resolvedAt)
    if (entry) {
      entry.resolvedAt = at
      entry.resolution = resolution
    } else {
      history.push({ question, askedAt: "", resolvedAt: at, resolution })
    }
  }
  request.questions = history
  delete request.awaiting
  return true
}

/** One resolution that a reading records for a question of an earlier request. */
export interface RecordedResolution {
  requestId: string
  resolution: QuestionResolution
}

/**
 * The resolutions that a reading records for the questions of earlier requests.
 *
 * A decision on a request concludes it: a request that is superseded was answered, and one
 * that is accepted was dropped. A request that continues another one carries the answer of
 * that one with it (D25).
 */
export function resolutionsOfReading(input: {
  decisions?: Array<{ request?: string; kind?: string }>
  requests?: Array<{ continues?: string }>
}): RecordedResolution[] {
  const resolutions: RecordedResolution[] = []
  for (const decision of input.decisions ?? []) {
    const requestId = decision.request?.trim()
    if (!requestId) continue
    if (decision.kind !== "accepted" && decision.kind !== "superseded") continue
    resolutions.push({ requestId, resolution: decision.kind === "superseded" ? "answered" : "dropped" })
  }
  for (const request of input.requests ?? []) {
    const requestId = request.continues?.trim()
    if (!requestId) continue
    resolutions.push({ requestId, resolution: "continued" })
  }
  return resolutions
}
