/**
 * The decision of the write gate of the request contract.
 *
 * The gate answers one question: may this tool call change something? The rules that answer
 * it live here and not in the engine - they are rules of their own (D12 among them), and a
 * file that carries them stays readable.
 */

import { isShellTool, shellCommandOf } from "@cmoniq/cmoniq-ide-adapter"
import { activeBlockingScopeOf, pathsOverlap, type ScopedBlockingEntry } from "./blocked-paths.js"
import {
  evidenceState,
  hasAwaitingQuestions,
  isChatOnlyRecord,
  isJudgementNeeded,
  isRequestInProgress,
  verdictOfRequest,
  type MessageRecord,
} from "./model.js"
import {
  GATED_STATES,
  STATE_BLOCKED,
  STATE_QUESTION,
  STATE_UNVALIDATED,
  STATE_WORKING,
  type MessageState,
} from "./states.js"
import { recordAfterRequest, requestChainOf } from "./request-chain.js"
import { classifyWriteTargets, toolChangesSomething } from "./write-detect.js"

/** Explicit refusal category of the request-contract write gate. */
export type WriteGateRefusalKind =
  | "no_record"
  | "chat_only"
  | "reading"
  | "blocked"
  | "question"
  | "unvalidated"

export interface GateResult {
  allowed: boolean
  state?: MessageState | "none"
  recordId?: string
  refusalKind?: WriteGateRefusalKind
  reason?: string
}

/** The tools that record the contract - the way out of every refusal of the gate. */
function toolsOf(style: "cli" | "tools"): { read: string; question: string; validation: string } {
  if (style === "tools") {
    return { read: "read_request", question: "clarify_request", validation: "validate_request" }
  }
  return {
    read: "rattorney request reading",
    question: "rattorney request clarify",
    validation: "rattorney request validation",
  }
}

/**
 * The hint for a shell command that carries the reading behind another command.
 *
 * Only a shell command that starts with `rattorney request` passes the gate as a reading
 * (SRQ-RAT-179): `cd <dir> && rattorney request reading ...` is judged as a whole, so the
 * refusal names the shape that passes - the agent is calling the reading already.
 */
function buriedReadingHint(tool: string, input: Record<string, unknown>): string {
  if (!isShellTool(tool)) return ""
  if (!/\brattorney\s+request\s+reading\b/.test(shellCommandOf(input))) return ""
  return " The reading in this command runs after another command, and only a shell command that starts with `rattorney request` passes as a reading: run `rattorney request reading ...` as a command of its own, first, without a `cd` before it."
}

/**
 * The refusal of a message that was recorded as read-only (D12).
 *
 * The message names the cause with the record it belongs to, the way out as a tool that
 * works as printed, and the decision that holds the rule - a refusal that only says "no"
 * costs a turn.
 */
export function chatOnlyRefusal(recordId: string, readTool: string): string {
  return [
    `REFUSED: the message ${recordId} is recorded as read-only - it carries a chat note and no request, and no open request of this session covers the work.`,
    `Way out: record the work as a request with "${readTool}" - no approval from the user is needed - and the write is allowed again.`,
    "Rule: a read-only chat record cannot authorize writes until a request is recorded (D12).",
  ].join("\n")
}

/**
 * Whether an earlier message of the session carries an unblocked request that is still in flight.
 *
 * Only an active, unblocked request covers ongoing work during a later chat note (D12). A request
 * waiting on a blocking question (D17/D19/D30), carrying an unasked blocking ambiguity verdict, or
 * already validated as judgement-needed must not unblock writes on a read-only message.
 */
export function openRequestCoversWork(earlierRecords: readonly MessageRecord[]): boolean {
  return earlierRecords.some((record) =>
    record.requests.some(
      (request) =>
        isRequestInProgress(request) &&
        !hasAwaitingQuestions(request) &&
        !isJudgementNeeded(request) &&
        verdictOfRequest(request) !== "blocking",
    ),
  )
}

/** Format a refusal when a write matches or may affect a `blockedPaths`-scoped blocking question/ambiguity. */
function scopedBlockingRefusal(params: {
  recordId: string
  state: typeof STATE_BLOCKED | typeof STATE_QUESTION
  questionTool: string
  entries: readonly ScopedBlockingEntry[]
  matched?: { readonly writtenPath: string; readonly blockedPath: string; readonly entry: ScopedBlockingEntry }
  uncertainReason?: string
}): string {
  const { recordId, state, questionTool, entries, matched, uncertainReason } = params
  const wayOut =
    state === STATE_BLOCKED
      ? `Record your clarifying question(s) with "${questionTool}" and wait for the user's answer before running dependent or uncertain-scope writes.`
      : "Wait for the user's answer before running dependent or uncertain-scope writes; writes whose resolved repo-relative paths are disjoint from blockedPaths may still proceed."
  if (matched) {
    return [
      `REFUSED: write target "${matched.writtenPath}" overlaps blocked scope "${matched.blockedPath}" held by ${matched.entry.kind === "blocked" ? "blocking ambiguity" : "blocking question"} on request ${matched.entry.requestId} in ${recordId} ("${matched.entry.text}").`,
      wayOut,
    ].join(" ")
  }
  const scopes = [...new Set(entries.flatMap((entry) => entry.blockedPaths))].join(", ")
  return [
    `REFUSED: this write has uncertain scope (${uncertainReason ?? "target paths cannot be statically verified"}) while ${state === STATE_BLOCKED ? "a blocking ambiguity" : "blocking question(s)"} remain open in ${recordId} (blockedPaths: ${scopes}).`,
    wayOut,
  ].join(" ")
}

/**
 * Decide whether a tool call may change something.
 *
 * The facts of the session are the input: the record that is on record now and the records
 * of the earlier messages of the same session. A tool that changes nothing passes - the
 * gate governs the changes, not the reading.
 */
export function decideWriteGate(params: {
  record: MessageRecord | undefined
  earlierRecords: readonly MessageRecord[]
  tool: string
  input: Record<string, unknown>
  toolStyle: "cli" | "tools"
  cwd?: string
  repoRoot?: string
}): GateResult {
  const { record, earlierRecords, tool, input, toolStyle, cwd, repoRoot } = params
  // A shell command that starts with `rattorney request`: the request command passes, and the
  // further commands are judged on the session state after it (SRQ-RAT-179).
  const chain = requestChainOf(tool, input)
  if (chain) {
    const rest = { ...input, command: chain.rest, CommandLine: chain.rest }
    return decideWriteGate({ ...params, record: recordAfterRequest(chain, record), input: rest })
  }
  if (!toolChangesSomething(tool, input)) {
    return { allowed: true }
  }
  const { read: readTool, question: questionTool, validation: validationTool } = toolsOf(toolStyle)
  if (!record) {
    return {
      allowed: false,
      state: "none",
      refusalKind: "no_record",
      reason: "No request of this session is on record. Nothing may be changed without a request on record.",
    }
  }

  // D12: a message recorded as read-only (chat-only) raises no work. Nothing may be changed
  // on it until the agent records a request for it - the upgrade needs no approval.
  if (isChatOnlyRecord(record) && !openRequestCoversWork(earlierRecords)) {
    return {
      allowed: false,
      state: STATE_WORKING,
      recordId: record.id,
      refusalKind: "chat_only",
      reason: chatOnlyRefusal(record.id, readTool),
    }
  }

  const state = evidenceState(record)
  if (!GATED_STATES.has(state)) {
    // Also verify no open request carries an unasked blocking verdict.
    const blocking = record.requests.find((r) => !r.decision && !hasAwaitingQuestions(r) && verdictOfRequest(r) === "blocking")
    if (!blocking) return { allowed: true, state, recordId: record.id }
    const scope = activeBlockingScopeOf(record)
    if (scope.kind === "scoped") {
      const classification = classifyWriteTargets(tool, input, cwd, repoRoot ?? record.repo)
      if (classification.kind === "uncertain") {
        return {
          allowed: false,
          state: STATE_BLOCKED,
          recordId: record.id,
          refusalKind: "blocked",
          reason: scopedBlockingRefusal({
            recordId: record.id,
            state: STATE_BLOCKED,
            questionTool,
            entries: scope.entries,
            uncertainReason: classification.reason,
          }),
        }
      }
      for (const writtenPath of classification.paths) {
        for (const entry of scope.entries) {
          const blockedPath = entry.blockedPaths.find((candidate) => pathsOverlap(writtenPath, candidate))
          if (blockedPath) {
            return {
              allowed: false,
              state: STATE_BLOCKED,
              recordId: record.id,
              refusalKind: "blocked",
              reason: scopedBlockingRefusal({
                recordId: record.id,
                state: STATE_BLOCKED,
                questionTool,
                entries: scope.entries,
                matched: { writtenPath, blockedPath, entry },
              }),
            }
          }
        }
      }
      return { allowed: true, state, recordId: record.id }
    }
    return {
      allowed: false,
      state: STATE_BLOCKED,
      recordId: record.id,
      refusalKind: "blocked",
      reason: `Request ${blocking.id} has a "blocking" ambiguity verdict. Record your clarifying question(s) with "${questionTool}" and wait for the user's answer.`,
    }
  }

  if (state === STATE_BLOCKED || state === STATE_QUESTION) {
    const scope = activeBlockingScopeOf(record)
    if (scope.kind === "none") {
      return { allowed: true, state, recordId: record.id }
    }
    if (scope.kind === "scoped") {
      const classification = classifyWriteTargets(tool, input, cwd, repoRoot ?? record.repo)
      const refusalKind: WriteGateRefusalKind = state === STATE_BLOCKED ? "blocked" : "question"
      if (classification.kind === "uncertain") {
        return {
          allowed: false,
          state,
          recordId: record.id,
          refusalKind,
          reason: scopedBlockingRefusal({
            recordId: record.id,
            state,
            questionTool,
            entries: scope.entries,
            uncertainReason: classification.reason,
          }),
        }
      }
      for (const writtenPath of classification.paths) {
        for (const entry of scope.entries) {
          const blockedPath = entry.blockedPaths.find((candidate) => pathsOverlap(writtenPath, candidate))
          if (blockedPath) {
            return {
              allowed: false,
              state,
              recordId: record.id,
              refusalKind,
              reason: scopedBlockingRefusal({
                recordId: record.id,
                state,
                questionTool,
                entries: scope.entries,
                matched: { writtenPath, blockedPath, entry },
              }),
            }
          }
        }
      }
      return { allowed: true, state, recordId: record.id }
    }
  }

  let reason: string
  let refusalKind: WriteGateRefusalKind
  switch (state) {
    case STATE_BLOCKED:
      refusalKind = "blocked"
      reason = `A request in ${record.id} carries a "blocking" ambiguity verdict. Record your clarifying question(s) with "${questionTool}" and stop until answered.`
      break
    case STATE_QUESTION:
      refusalKind = "question"
      reason = `Clarification question(s) await the user's answer in ${record.id}. Stop and wait before changing anything.`
      break
    case STATE_UNVALIDATED:
      refusalKind = "unvalidated"
      reason = `The response is on record in ${record.id}, but validation is missing. Call "${validationTool}" before changing anything.`
      break
    default:
      refusalKind = "reading"
      reason = `The reading of ${record.id} is missing. Call "${readTool}" (or set "chat": "no task - read-only" for non-tasks) before changing anything.${buriedReadingHint(tool, input)}`
      break
  }
  return { allowed: false, state, recordId: record.id, refusalKind, reason }
}
