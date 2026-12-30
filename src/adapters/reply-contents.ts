import type { RequestContractEngine } from "../core/engine.js"
import { hasAwaitingQuestions, isChatOnlyRecord } from "../core/model.js"
import { governingOf } from "../core/target-record.js"
import {
  buildContractState,
  type ContractStateRequestItem,
  type ContractStateSettledItem,
} from "./contract-state.js"

/**
 * What the reply to the developer has to contain, as part of the answer of a request tool.
 *
 * The text names only what the records of the session know: the requests of the governing message
 * with their results, the open questions, the requests of earlier messages that a decision settled
 * since the message arrived, and a closing state that is not free to choose. An answer of a tool
 * reaches the agent in every program, with hooks and without (SRQ-RAT-209).
 */

/**
 * The name of a request of the governing message.
 *
 * An answer never repeats what a message or its reading says (SRQ-RAT-178), so a request without a
 * title gets its place in the message, and the agent finds the words.
 */
function nameOf(request: ContractStateRequestItem, index: number): string {
  return request.title ?? `Request ${index + 1}, name it in a few words`
}

function settledLine(settled: readonly ContractStateSettledItem[]): string {
  return `*Settled from earlier:* ${settled.map((item) => `**${item.title ?? "an earlier request without a title"}** (${item.kind})`).join(" · ")}`
}

/** The text for a message with requests. */
function renderContents(
  requests: readonly ContractStateRequestItem[],
  settled: readonly ContractStateSettledItem[],
): string {
  const lines = ["Start your reply with this list (no raw IDs):", "", "**Requests in this message**", ...requests.map((request, index) => `- **${nameOf(request, index)}** · \`${request.outcome}\``)]
  if (settled.length > 0) lines.push("", settledLine(settled))

  const isJudgementOpen = requests.some(({ outcome }) => outcome === "judgement needed")
  const body = [
    ...(requests.some(({ outcome }) => outcome === "completed") ? ["the observed evidence of each `completed` request"] : []),
    ...(isJudgementOpen ? ["the doubt for each `judgement needed` request (put its lettered options once in the closing `tl;dr`, recommended first when one exists)"] : []),
  ]
  if (body.length > 0) lines.push("", `In the body: ${body.join("; ")}.`)

  const questions = requests.flatMap((request, index) =>
    (request.questions ?? []).map((question) => `- **${nameOf(request, index)}:** ${question}`),
  )
  if (questions.length > 0) lines.push("", "Ask in the body (put any lettered options once in the closing `tl;dr`, recommended first when one exists):", ...questions)

  const blockers = [
    ...(isJudgementOpen ? ["a request needs the judgement of the developer"] : []),
    ...(questions.length > 0 ? ["a blocking question is open"] : []),
  ]
  lines.push(
    "",
    blockers.length > 0
      ? `Close with \`ACTION REQUIRED — do not close yet\` (${blockers.join("; ")}).`
      : "Closing state: no request blocks it. Judge it yourself; uncommitted or unstable work means that the session cannot be closed yet.",
  )
  return lines.join("\n")
}

/**
 * Add the reply contents to the answer of a request tool, when the call made them due.
 *
 * They are due when the call validated a request of the governing message or asked a question on it,
 * and the message then misses no validation or holds a blocking question. After a chat note, only
 * the line about the settled requests is due.
 */
export async function withReplyContents(
  answer: string,
  engine: RequestContractEngine,
  session: string,
  /** The requests that the call validated or asked about; empty after a reading or a refusal. */
  requestIds: readonly string[],
): Promise<string> {
  const records = await engine.viewSession(session)
  const current = governingOf(records)
  if (!current) return answer

  const isChatOnly = isChatOnlyRecord(current)
  const isTouched = current.requests.some(({ id }) => requestIds.includes(id))
  const isDue =
    current.requests.some(hasAwaitingQuestions) ||
    current.requests.every((request) => request.validation !== undefined || request.decision !== undefined)
  if (!isChatOnly && !(isTouched && isDue)) return answer

  // A commit decides a request of the governing message in the same turn: it stands in the list, so
  // only the records of the other messages name settled requests.
  const { requests, settled } = await buildContractState({
    engine,
    records: records.filter(({ id }) => id !== current.id),
    current,
  })
  if (!isChatOnly) return `${answer}\n\n${renderContents(requests, settled)}`
  return settled.length > 0 ? `${answer}\n\nInclude this line in your reply:\n${settledLine(settled)}` : answer
}
