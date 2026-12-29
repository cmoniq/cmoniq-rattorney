/**
 * The judgement of a shell command for the gates of rattorney: does it change something?
 *
 * ide-adapter reads and judges the command the same way for every tool. rattorney adds one
 * exception: the commands with which the agent records its request contract never count.
 */

import {
  innerCommands,
  readShellText,
  shellCommandWrites,
  shellWords,
  splitShellCommands,
  takeRedirections,
  unwrapInvocation,
} from "@cmoniq/cmoniq-ide-adapter"

/** The command groups with which the agent records its reading, a question, a validation or its charter. */
const CONTRACT_GROUPS = new Set(["request", "charter", "store"])

/** Store-only `rattorney task` subcommands that write only rattorney metadata (never workspace files). */
const RATTORNEY_TASK_STORE_SUBCOMMANDS = new Set([
  "create",
  "list",
  "maintenance",
  "ready",
  "show",
  "history",
  "supersede-attempt",
  "delivery",
  "confirm-delivery",
  "record-merge",
  "claim",
  "renew",
  "release",
  "update",
  "snooze",
  "focus-step",
  "plan",
  "verify",
  "rename-check",
  "note",
  "close",
])

/** Store-only `rattorney` command groups whose writes touch only rattorney records, never workspace files. */
const RATTORNEY_BOOKKEEPING_GROUPS = new Set(["incident", "memory", "request", "charter", "store"])

/** Whether commands only record the request contract; a bare `true` or `false` may follow as a fallback. */
function recordContract(commands: readonly string[]): boolean {
  let records = false
  for (const command of commands) {
    const taken = takeRedirections(command)
    if (!taken || taken.targets.some((target) => target !== "/dev/null")) return false
    const invocation = unwrapInvocation(shellWords(taken.command))
    if (!invocation) return false
    const { name, args } = invocation
    if ((name === "true" || name === "false") && args.length === 0) continue
    if (name !== "rattorney" || !CONTRACT_GROUPS.has(args[0] ?? "")) return false
    records = true
  }
  return records
}

/** Whether a parsed `rattorney` invocation only updates rattorney's own store (no editor or file export). */
function isRattorneyBookkeepingInvocation(name: string, args: readonly string[]): boolean {
  if (name !== "rattorney") return false
  const group = args[0] ?? ""
  if (RATTORNEY_BOOKKEEPING_GROUPS.has(group)) return true
  if (group === "task") {
    const sub = args[1] ?? ""
    return RATTORNEY_TASK_STORE_SUBCOMMANDS.has(sub)
  }
  return false
}

/**
 * Whether a shell command consists solely of rattorney store-bookkeeping commands
 * (`rattorney task <store-subcommand>`, `rattorney incident`, `rattorney memory`, etc.)
 * with no file redirections and no command substitutions.
 *
 * Used by the focus write gate (SRQ-RAT-175) so task bookkeeping passes without calling `focus_work`
 * while file writes and chained shell writes stay gated.
 */
export function isRattorneyWorkCommand(command: string): boolean {
  const read = readShellText(command)
  if (read === undefined || innerCommands(read).length > 0) return false
  const commands = splitShellCommands(read.text)
  let matched = false
  for (const part of commands) {
    const taken = takeRedirections(part)
    if (!taken || taken.targets.some((target) => target !== "/dev/null")) return false
    const invocation = unwrapInvocation(shellWords(taken.command))
    if (!invocation) return false
    const { name, args } = invocation
    if ((name === "true" || name === "false") && args.length === 0) continue
    if (name === "cd") continue
    if (!isRattorneyBookkeepingInvocation(name, args)) return false
    matched = true
  }
  return matched
}

/**
 * Whether a shell command is purely a `rattorney` request-contract command.
 *
 * The CLI is how the agent records its reading, question, or validation, so `rattorney request ...`
 * and `rattorney charter ...` commands are never blocked by the request-contract gate.
 */
export function isRattorneySelfCommand(command: string): boolean {
  const read = readShellText(command)
  return read !== undefined && innerCommands(read).length === 0 && recordContract(splitShellCommands(read.text))
}

export function commandChangesSomething(command: string): boolean {
  return shellCommandWrites(command, recordContract)
}
