import type { OutcomeLine } from "@cmoniq/cmoniq-logging"
import { getLogger } from "./logger.js"

/**
 * The outcome line of a command of the command line or of a tool call of the MCP server
 * (SRQ-RAT-147).
 *
 * One line per call: the command or the tool, the interface the call came through, the ids
 * of the records the call wrote and the code the call ended with. The library measures the
 * time of the call and writes it as `duration_ms`.
 */
export const CALL_FIELDS = ["command", "interface", "records", "exit_code"] as const

/** The name of a field of the outcome line of a call. */
export type CallField = (typeof CALL_FIELDS)[number]

/** The line of one call. */
export type CallLine = OutcomeLine<CallField>

/** The interface a call came through. */
export type CallInterface = "cli" | "mcp"

/** A call that runs now: its line, the ids of the records it wrote, and whether it answered. */
export interface RunningCall {
  /** The line the call writes when it ends. */
  readonly line: CallLine
  /** The ids of the records the call wrote. */
  readonly records: string[]
  /**
   * True when the command completed and answered legitimately even with a non-zero status
   * exit code (for example `worktree clean --fail-on-attention`).
   */
  answered: boolean
}

/**
 * The calls that run now, the last one first.
 *
 * A command of the command line can run another command (`reqflect` runs the command it
 * names): the record that the inner command writes belongs to the inner call, so the id
 * goes to the call that runs now.
 */
const running: RunningCall[] = []

/**
 * Opens the outcome line of a command or a tool call.
 *
 * Every field is given at the start: a field the call never sets would be written as
 * `missing`, and the line would warn about a field that the caller cannot fix.
 */
export function openCallLine(command: string, iface: CallInterface): RunningCall {
  const call: RunningCall = {
    line: getLogger().outcomeLine("call", CALL_FIELDS),
    records: [],
    answered: false,
  }
  call.line.set({ command, interface: iface, records: [], exit_code: null })
  running.push(call)
  return call
}

/**
 * Marks the call that runs now as answered even when its exit code is non-zero.
 *
 * Used by status/check commands (such as `worktree clean --fail-on-attention`) whose
 * non-zero exit signals a reported finding rather than a refused invocation.
 */
export function markCallAnswered(): void {
  const call = running.at(-1)
  if (!call) return
  call.answered = true
}

/**
 * Reports the id of a record that the call that runs now wrote.
 *
 * A write without a call (the service of the records, the plugin of the IDE) has no line
 * to write on, and the id is dropped.
 */
export function reportWrittenRecord(id: string): void {
  const call = running.at(-1)
  if (!call || !id) return
  if (call.records.includes(id)) return
  call.records.push(id)
  call.line.set({ records: [...call.records] })
}

/**
 * Ends the line of a call that ended with the given code.
 *
 * The code 0 means that the call did what it was asked; every other code is a refusal: the
 * command line refused a word or a rule, the MCP server refused the call with the code of
 * its error.
 */
export function endCallLine(call: RunningCall, exitCode: number): void {
  call.line.set({ exit_code: exitCode, records: [...call.records] })
  const answered = exitCode === 0 || call.answered
  call.line.end(answered ? "answered" : "refused", answered ? undefined : { level: "ERROR" })
  finishCall(call)
}

/** Ends the line of a call that broke before it could answer. */
export function endFailedCallLine(call: RunningCall, cause: Error): void {
  call.line.set({ exit_code: null, records: [...call.records] })
  call.line.end("failed", { level: "ERROR", err: cause })
  finishCall(call)
}

/** Takes the call out of the calls that run. */
function finishCall(call: RunningCall): void {
  const index = running.indexOf(call)
  if (index >= 0) running.splice(index, 1)
}
