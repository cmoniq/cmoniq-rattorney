/**
 * A shell command of the agent that starts with `rattorney request` (SRQ-RAT-179).
 *
 * The `rattorney request` command records the contract, so it passes the write gate and the
 * read budget. Every further command of the shell command - a pipe, a redirect and a chain -
 * is a command of the agent, judged on the session state after the `rattorney request`
 * command: the agent that writes the reading has defined it, whatever `&&`, `;`, `||` or `|`
 * joins the rest to it.
 *
 * The hook sees the shell command before any part of it runs, so the state after a reading is
 * the governing message with the reading the command carries. A reading that cannot be read
 * from the command - a value that a command substitution produces - leaves the state as it is.
 */

import { isShellTool, shellCommandOf } from "@cmoniq/cmoniq-ide-adapter"
import { validateAmbiguity } from "./reading-input.js"
import { REQUEST_OPEN } from "./states.js"
import type { MessageRecord, RequestEntry, RequestReading } from "./model.js"

/** The `rattorney request` command a shell command starts with, and what follows it. */
export interface RequestChain {
  /** The words of the `rattorney request` command, without their quotes. */
  readonly words: readonly string[]
  /**
   * Every further command, as a shell command of its own: `true` stands in for the
   * `rattorney request` command, so its redirects stay with it. Empty when nothing follows.
   */
  readonly rest: string
}

/** The command that stands in for the `rattorney request` command in the rest of a chain. */
const STAND_IN = "true"

/** A redirect at the start of a word: `>`, `>>`, `2>`, `2>&1`, `<`. */
const REDIRECT_START = /^\d*[<>]/

/** The characters that end a command outside of quotes. */
const COMMAND_END = new Set(["|", "&", ";", "\n", "<", ">"])

/**
 * Split a shell command into the `rattorney request` command it starts with and the rest.
 *
 * `undefined` when the shell command does not start with `rattorney request`, when its
 * quotes do not close, or when the `rattorney request` command runs another command itself
 * (`$(...)`, backticks, a heredoc) - such a command is judged as a whole, as before.
 */
export function splitRequestChain(command: string): RequestChain | undefined {
  const words: string[] = []
  let word = ""
  let inWord = false
  let quote = ""
  let end = command.length
  const flush = () => {
    if (inWord) words.push(word)
    word = ""
    inWord = false
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote !== "'" && (ch === "`" || (ch === "$" && command[i + 1] === "("))) return undefined
    if (quote) {
      if (ch === quote) quote = ""
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) word += command[++i]
      else word += ch
      continue
    }
    if (!inWord && REDIRECT_START.test(command.slice(i))) {
      end = i
      break
    }
    if (COMMAND_END.has(ch)) {
      end = i
      break
    }
    if (ch === " " || ch === "\t") {
      flush()
      continue
    }
    inWord = true
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === "\\" && i + 1 < command.length) word += command[++i]
    else word += ch
  }
  if (quote) return undefined
  flush()
  let start = 0
  while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start])) start++
  const cmdWords = words.slice(start)
  if (cmdWords[0]?.slice(cmdWords[0].lastIndexOf("/") + 1) !== "rattorney" || cmdWords[1] !== "request") return undefined
  const tail = command.slice(end)
  if (/^\s*<</.test(tail)) return undefined
  return { words: cmdWords, rest: tail.trim() ? `${STAND_IN} ${tail.trim()}` : "" }
}

/** The chain of a tool call: a shell tool whose command starts with `rattorney request`. */
export function requestChainOf(tool: string, input: Record<string, unknown>): RequestChain | undefined {
  if (!isShellTool(tool)) return undefined
  return splitRequestChain(shellCommandOf(input))
}

/** Whether the rest of a chain runs a command of its own, not only the redirects of the stand-in. */
export function hasFurtherCommand(chain: RequestChain): boolean {
  return chain.rest.split(/&&|\|\||;|\||\n/).some((part) => {
    const name = part.trim().split(/\s+/)[0] ?? ""
    return name !== "" && name !== STAND_IN
  })
}

/** Whether the `rattorney request` command of a chain records a reading. */
export function recordsReading(chain: RequestChain): boolean {
  return chain.words[2] === "reading"
}

/** The value of a flag of the words: `--name value` or `--name=value`. */
function flagOf(words: readonly string[], name: string): string | undefined {
  for (let i = 0; i < words.length; i++) {
    if (words[i] === `--${name}`) return words[i + 1]
    if (words[i].startsWith(`--${name}=`)) return words[i].slice(name.length + 3)
  }
  return undefined
}

/** The requests and the chat note of the reading a command carries; `undefined` when none can be read. */
function readingOf(words: readonly string[]): { requests: RequestReading[]; chat: string } | undefined {
  const json = flagOf(words, "json")
  let parsed: Record<string, unknown> = {}
  if (json !== undefined) {
    try {
      const value: unknown = JSON.parse(json)
      if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
      parsed = value as Record<string, unknown>
    } catch {
      return undefined
    }
  }
  // The verdict of an ambiguity is read as the gate reads it on record (verdictOfRequest).
  const requests = Array.isArray(parsed.requests) ? (parsed.requests as RequestReading[]) : []
  const chat = flagOf(words, "chat") ?? (typeof parsed.chat === "string" ? parsed.chat : "")
  if (requests.length === 0 && !chat.trim()) return undefined
  return { requests, chat: chat.trim() }
}

/**
 * The governing message as it is after the `rattorney request` command of a chain.
 *
 * Only a reading changes what the gate decides on: it raises the requests it carries, or - with
 * no request - records the chat note. Any other `rattorney request` command, and a reading that
 * cannot be read from the command, leaves the governing message as it is.
 */
export function recordAfterRequest(chain: RequestChain, record: MessageRecord | undefined): MessageRecord | undefined {
  if (!record || !recordsReading(chain) || record.requests.length > 0 || record.message?.chat) return record
  const reading = readingOf(chain.words)
  if (!reading) return record
  if (reading.requests.length === 0) return { ...record, message: { ...(record.message ?? {}), chat: reading.chat } }
  const raised: RequestEntry[] = reading.requests.map((request, index) => {
    // Only validated `blockedPaths` may narrow the gate in a chained shell reading; malformed
    // `blockedPaths` falls back to an unscoped blocking ambiguity (fail-closed).
    let sanitized: RequestReading = request
    if (request && typeof request === "object" && request.ambiguity !== undefined) {
      const checked = validateAmbiguity(request.ambiguity)
      if (checked.ambiguity) {
        sanitized = { ...request, ambiguity: checked.ambiguity }
      } else if (typeof request.ambiguity === "object" && request.ambiguity !== null) {
        const { blockedPaths: _ignored, ...restAmb } = request.ambiguity as unknown as Record<string, unknown>
        sanitized = { ...request, ambiguity: restAmb as unknown as RequestReading["ambiguity"] }
      }
    }
    return {
      id: `${record.stamp}_r${index + 1}`,
      reading: sanitized,
      state: REQUEST_OPEN,
    }
  })
  return { ...record, requests: raised }
}
