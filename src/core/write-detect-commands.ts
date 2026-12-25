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
