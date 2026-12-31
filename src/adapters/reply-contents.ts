import type { RequestContractEngine } from "../core/engine.js"
import { hasAwaitingQuestions, isChatOnlyRecord, type OpenHoldSummary, type RequestEntry } from "../core/model.js"
import { formatNoReplyDefaultSummary } from "../core/no-reply-default.js"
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
 * with their results, the open questions, the open request holds, the requests of earlier messages
 * that a decision settled since the message arrived, and a closing state that is not free to
 * choose. An answer of a tool reaches the agent in every program, with hooks and without (SRQ-RAT-209).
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

function holdLabelOf(hold: OpenHoldSummary, currentRequests: readonly RequestEntry[]): string {
  if (hold.title) return hold.title
  const currentIndex = currentRequests.findIndex((req) => req.id === hold.requestId)
  if (currentIndex >= 0) return `Request ${currentIndex + 1}, name it in a few words`
  return "an earlier request without a title"
}

function settledLine(settled: readonly ContractStateSettledItem[]): string {
  return `*Settled from earlier:* ${settled
    .map((item) => {
      const suffix =
        item.autoExpired === "session-end-unvalidated"
          ? `${item.kind}, session ended without validation`
          : item.autoExpired === "task-transition"
            ? `${item.kind}, linked task updated`
            : item.autoExpired
              ? `${item.kind}, no-reply default`
              : item.kind
      return `**${item.title ?? "an earlier request without a title"}** (${suffix})`
    })
    .join(" · ")}`
}

function openHoldsLines(
  openHolds: readonly OpenHoldSummary[],
  currentRequests: readonly RequestEntry[],
): string[] {
  if (openHolds.length === 0) return []
  return [
    "**Open holds**",
    ...openHolds.map(
      (hold) => `- **${holdLabelOf(hold, currentRequests)}:** \`${hold.operation}\` (held — awaits developer answer)`,
    ),
  ]
}

function openHoldBlockerText(openHolds: readonly OpenHoldSummary[]): string | undefined {
  if (openHolds.length === 0) return undefined
  if (openHolds.length === 1) {
    return `an open hold awaits the developer's answer: "${openHolds[0]!.operation}"`
  }
  const ops = openHolds.map((hold) => `"${hold.operation}"`).join(", ")
  return `${openHolds.length} open holds await the developer's answer: ${ops}`
}

/** The text for a message with requests. */
function renderContents(
  requests: readonly ContractStateRequestItem[],
  settled: readonly ContractStateSettledItem[],
  openHolds: readonly OpenHoldSummary[],
  currentRequests: readonly RequestEntry[],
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

  if (openHolds.length > 0) {
    lines.push("", ...openHoldsLines(openHolds, currentRequests))
  }

  const openWaiting = requests.filter(
    (req) => req.outcome === "judgement needed" || (req.questions?.length ?? 0) > 0,
  )
  const hardJudgement = openWaiting.some((req) => req.outcome === "judgement needed" && !req.noReplyDefault)
  const hardQuestion = openWaiting.some((req) => (req.questions?.length ?? 0) > 0 && !req.noReplyDefault)
  const defaultBacked = openWaiting.filter((req) => req.noReplyDefault !== undefined)
  const holdBlocker = openHoldBlockerText(openHolds)

  const blockers = [
    ...(hardJudgement ? ["a request needs the judgement of the developer"] : []),
    ...(hardQuestion ? ["a blocking question is open"] : []),
    ...(holdBlocker ? [holdBlocker] : []),
  ]
  if (blockers.length > 0) {
    lines.push("", `Close with \`ACTION REQUIRED — do not close yet\` (${blockers.join("; ")}).`)
  } else if (defaultBacked.length > 0) {
    const defaultsText = defaultBacked
      .map((req) => formatNoReplyDefaultSummary(req.noReplyDefault!))
      .join("; ")
    lines.push(
      "",
      `Close with \`SAFE TO CLOSE — no reply defaults to ${defaultsText}\` (state what no reply or closing the session records, and that replying overrides it).`,
    )
  } else {
    lines.push(
      "",
      "Closing state: no request blocks it. Judge it yourself; uncommitted or unstable work means that the session cannot be closed yet.",
    )
  }
  return lines.join("\n")
}

/**
 * Add the reply contents to the answer of a request tool, when the call made them due.
 *
 * They are due when the call validated a request of the governing message or asked a question on it,
 * and the message then misses no validation or holds a blocking question. After a chat note, settled
 * requests and any open request holds are surfaced.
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
  const { requests, settled, openHolds = [] } = await buildContractState({
    engine,
    records: records.filter(({ id }) => id !== current.id),
    current,
  })
  if (!isChatOnly) return `${answer}\n\n${renderContents(requests, settled, openHolds, current.requests)}`

  if (settled.length === 0 && openHolds.length === 0) return answer
  if (openHolds.length === 0) return `${answer}\n\nInclude this line in your reply:\n${settledLine(settled)}`
  const chatParts: string[] = []
  if (settled.length > 0) chatParts.push(settledLine(settled))
  chatParts.push(...openHoldsLines(openHolds, current.requests))
  const holdBlocker = openHoldBlockerText(openHolds)!
  chatParts.push("", `Close with \`ACTION REQUIRED — do not close yet\` (${holdBlocker}).`)
  return `${answer}\n\nInclude in your reply:\n${chatParts.join("\n")}`
}
