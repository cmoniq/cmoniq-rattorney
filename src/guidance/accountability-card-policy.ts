import type {
  ContractStateActiveRequest,
  ContractStateMessageContext,
  ContractStateRequestItem,
} from "../adapters/contract-state.js"

/**
 * Rattorney-owned active-requests accountability-card guidance policy (`t-cb3a7c`).
 *
 * Selects active requests, formats full/brief/nudge rows and non-neutral message context, and
 * enforces the contribution contract's per-string (`512` B), array-length (`32`), and total-facts
 * (`4096` B) caps so even sessions with many long active requests name every request in one card.
 */

/** Longest row of the full card per item (stays safely within `MAX_FACT_STRING_BYTES = 512`). */
export const MAX_FULL_ROW_BYTES = 480
/** Longest row of the brief card: a session with many requests still fits into one message. */
export const MAX_BRIEF_ROW_CHARS = 160
/** Longest name of a request in the nudge card while the context holds the full card. */
export const MAX_NUDGE_ROW_CHARS = 80
/** Maximum number of rows carried in one contribution array fact (`MAX_FACT_ARRAY_ITEMS = 32`). */
export const MAX_CARD_ROWS = 32
/** Safe UTF-8 byte budget for the serialized `contribute.facts` payload (contract cap is `4096` B). */
const SAFE_FACTS_JSON_BYTES = 3900
/** Maximum UTF-8 byte length for optional message mood/disclosure context strings. */
const MAX_CONTEXT_STRING_BYTES = 480

/** Minimal contract slice needed to decide accountability-card eligibility and facts. */
export interface AccountabilityCardPolicyInput {
  readonly activeRequests?: readonly ContractStateActiveRequest[]
  readonly requests?: readonly ContractStateRequestItem[]
  readonly message?: ContractStateMessageContext
}

/** Bounded dynamic facts matching `rattorney/accountability-card` compiled `factKeys`. */
export interface AccountabilityCardFacts {
  readonly activeCount: number
  readonly rows: readonly string[]
  readonly briefRows: readonly string[]
  readonly nudgeRows: readonly string[]
  readonly contextBlock: string
  readonly contextBrief: string
}

/** Owner policy decision for `rattorney/accountability-card`. */
export type AccountabilityCardDecision =
  | { readonly action: "publish"; readonly facts: AccountabilityCardFacts }
  | { readonly action: "withdraw"; readonly reason: string }

function shortenChars(text: string, limit: number): string {
  if (limit <= 1) return text.slice(0, Math.max(0, limit))
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

function shortenUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const ellipsis = "…"
  const target = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, "utf8"))
  let out = text
  while (out.length > 0 && Buffer.byteLength(out, "utf8") > target) {
    const excess = Buffer.byteLength(out, "utf8") - target
    const step = Math.max(1, Math.floor(excess / 2))
    out = out.slice(0, Math.max(0, out.length - step))
  }
  return `${out}${ellipsis}`
}

function activeRequestsOf(input: AccountabilityCardPolicyInput): readonly ContractStateActiveRequest[] {
  const list = input.activeRequests ?? []
  if (list.length > 0) return list
  return (input.requests ?? [])
    .filter(({ outcome }) => outcome === "in progress")
    .map((request) => ({
      meaning: request.meaning,
      ...(request.expectedResult ? { expectedResult: request.expectedResult } : {}),
      ...(request.higherGoal ? { higherGoal: request.higherGoal } : {}),
      ...(request.ambiguity ? { ambiguity: request.ambiguity } : {}),
      phase: "working",
    }))
}

function formatFullRow(req: ContractStateActiveRequest): string {
  const exp = req.expectedResult ? ` → expected: ${req.expectedResult}` : ""
  const goal = req.higherGoal ? ` (goal: ${req.higherGoal})` : ""
  const amb = req.ambiguity ? ` [ambiguity (${req.ambiguity.verdict}): ${req.ambiguity.text}]` : ""
  return `- [${req.phase}] ${req.current ? "**← current** " : ""}${req.meaning}${exp}${goal}${amb}`
}

function formatNudgeItem(req: ContractStateActiveRequest, meaningLimit: number): string {
  const prefix = req.current ? "← current " : ""
  return `${prefix}${shortenChars(req.meaning, meaningLimit)}`
}

function formatMessageContextLines(message: ContractStateMessageContext | undefined): string[] {
  if (!message) return []
  const lines: string[] = []
  const mood = message.mood?.filter((entry) => entry.target && entry.sentiment) ?? []
  if (mood.length > 0) {
    lines.push(`User mood: ${mood.map((entry) => `${entry.target}: ${entry.sentiment}`).join("; ")}`)
  }
  const disclosure = message.selfDisclosure?.trim()
  if (disclosure) {
    lines.push(`User context: ${disclosure}`)
  }
  return lines
}

function fitFactsWithinBudget(
  requests: readonly ContractStateActiveRequest[],
  contextLines: readonly string[],
): AccountabilityCardFacts {
  const visible = requests.slice(0, MAX_CARD_ROWS)
  const rawFull = visible.map(formatFullRow)

  const contextBlockRaw = contextLines.length > 0 ? `\n${contextLines.join("\n")}` : ""
  const contextBriefRaw = contextLines.length > 0 ? ` ${contextLines.join(" | ")}.` : ""
  const contextBlock = shortenUtf8Bytes(contextBlockRaw, MAX_CONTEXT_STRING_BYTES)
  const contextBrief = shortenUtf8Bytes(contextBriefRaw, MAX_CONTEXT_STRING_BYTES)

  const build = (fullCapBytes: number, briefCapChars: number, nudgeCapChars: number): AccountabilityCardFacts => {
    const rows = rawFull.map((row) => shortenUtf8Bytes(row, fullCapBytes))
    const briefRows = rawFull.map((row) => shortenUtf8Bytes(shortenChars(row, briefCapChars), MAX_FULL_ROW_BYTES))
    const nudgeRows = visible.map((req) => shortenUtf8Bytes(formatNudgeItem(req, nudgeCapChars), MAX_FULL_ROW_BYTES))
    return {
      activeCount: requests.length,
      rows,
      briefRows,
      nudgeRows,
      contextBlock,
      contextBrief,
    }
  }

  let candidate = build(MAX_FULL_ROW_BYTES, MAX_BRIEF_ROW_CHARS, MAX_NUDGE_ROW_CHARS)
  if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= SAFE_FACTS_JSON_BYTES) {
    return candidate
  }

  // Proportionally tighten per-row caps when a session carries many long active requests so every
  // active request remains named in full, brief, and nudge forms within the 4096-byte facts cap.
  const count = Math.max(1, visible.length)
  const overhead = Buffer.byteLength(
    JSON.stringify({ activeCount: requests.length, rows: [], briefRows: [], nudgeRows: [], contextBlock, contextBrief }),
    "utf8",
  )
  const perRequestTotal = Math.max(48, Math.floor((SAFE_FACTS_JSON_BYTES - overhead - count * 18) / count))
  const fullCap = Math.max(24, Math.min(MAX_FULL_ROW_BYTES, Math.floor(perRequestTotal * 0.42)))
  const briefCap = Math.max(24, Math.min(MAX_BRIEF_ROW_CHARS, Math.floor(perRequestTotal * 0.34)))
  const nudgeCap = Math.max(16, Math.min(MAX_NUDGE_ROW_CHARS, Math.floor(perRequestTotal * 0.24)))
  candidate = build(fullCap, briefCap, nudgeCap)

  let scale = 0.85
  while (Buffer.byteLength(JSON.stringify(candidate), "utf8") > SAFE_FACTS_JSON_BYTES && scale > 0.2) {
    candidate = build(
      Math.max(18, Math.floor(fullCap * scale)),
      Math.max(18, Math.floor(briefCap * scale)),
      Math.max(14, Math.floor(nudgeCap * scale)),
    )
    scale -= 0.15
  }
  return candidate
}

/** Evaluate whether `rattorney/accountability-card` should be published or withdrawn for this contract state. */
export function evaluateAccountabilityCardGuidance(
  input: AccountabilityCardPolicyInput | undefined,
): AccountabilityCardDecision {
  if (!input) return { action: "withdraw", reason: "no open contract record" }
  const requests = activeRequestsOf(input)
  if (requests.length === 0) {
    return { action: "withdraw", reason: "no active requests in session" }
  }
  const contextLines = formatMessageContextLines(input.message)
  return {
    action: "publish",
    facts: fitFactsWithinBudget(requests, contextLines),
  }
}
