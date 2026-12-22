import { renderCharter } from "../charter/manager.js"
import type { Charter } from "../charter/types.js"

/**
 * The instruction that the OpenCode adapter injects into a session.
 *
 * The rules of the request contract come from the charter and from nowhere else (D18): the
 * adapter adds the interface - the tools and the arguments they take - and the moment the
 * session stands in. A rule that the adapter wrote itself would be a second source of the
 * rules, and the two would drift apart.
 */

/**
 * The tools of the contract, as the instruction names them.
 *
 * One list, so that the instruction the plugin injects and the instruction the documentation
 * quotes cannot drift apart. It names the tools and the fields they take - the interface.
 * What the agent has to do with them is a rule, and a rule belongs to the charter.
 */
const BANNER_BAR = "════════════════════"

/**
 * The reading tool manual shown while a user message waits for `read_request`.
 *
 * Kept focused on the immediate required step so the agent sees exactly how to call
 * `read_request` (for new requests, continuations/answers like `1A`/`continue`, or `chat`).
 */
function readingToolLines(): string[] {
  return [
    `- "read_request": write the message fields ("facts", "self-disclosure", "mood": [{"target", "sentiment"}]) and either "requests" (each with "title", "requested-action", "expected-result", optional "higher-goal", optional "requirements": ["SRQ-RAT-140", "UC-RAT-001"], optional "ambiguity": {"text", "verdict": "blocking" | "unimportant"}) OR "chat" (e.g. {"facts": "...", "chat": "no task - read-only"}).`,
    `  For short replies or continuations (e.g. "continue", "1A, 2B", "yes"), judge them against the open requests above and record the reading via "read_request" (with "decisions" / continuation request / or "chat") before calling any other tool.`,
  ]
}

/**
 * The moment the session stands in - what the instruction is about right now.
 *
 * Wrapped in a structured ATTENTION banner with a unique id so it draws the agent's focus
 * immediately and can be cleanly stripped from context later.
 */
function attentionBanner(phase: "request" | "clarification", recordId: string): string {
  const line =
    phase === "clarification"
      ? `Unread user message (${recordId}): call "read_request" first (record a new request, answer/continue an open request for replies like 1A/continue, or "chat" for read-only questions) before any other tool.`
      : `Unread user message (${recordId}): call "read_request" first (record a new request, answer/continue an open request for replies like 1A/continue, or "chat" for read-only questions) before any other tool.`
  return [
    `${BANNER_BAR} [rattorney:reading:${recordId}] ATTENTION ${BANNER_BAR}`,
    line,
    `${BANNER_BAR} [/rattorney:reading:${recordId}] ${BANNER_BAR}`,
  ].join("\n")
}

/**
 * The instruction of a phase, without the charter.
 *
 * The charter is the user's own text and can differ per installation: the documentation quotes
 * the instruction without it, and the plugin injects the charter of the machine it runs on.
 */
export function phaseInstruction(phase: "request" | "clarification", recordId: string): string {
  return [
    attentionBanner(phase, recordId),
    ``,
    `Request contract active for record ${recordId}.`,
    ``,
    `Tools:`,
    ...readingToolLines(),
  ].join("\n")
}

/**
 * The instruction the plugin injects: the phase, with the charter of the machine.
 *
 * Every clause of the charter in use is in the text - in both phases, and in full: a rule
 * that the agent gets only in its short form is a rule it may not know (SRQ-RAT-037).
 */
export function buildInstruction(phase: "request" | "clarification", recordId: string, charter: Charter): string {
  return [
    attentionBanner(phase, recordId),
    ``,
    `Request contract active for record ${recordId}.`,
    ``,
    `Charter clauses:`,
    renderCharter(charter),
    ``,
    `Tools:`,
    ...readingToolLines(),
  ].join("\n")
}
