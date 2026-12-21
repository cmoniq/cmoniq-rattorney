/**
 * The command substitutions of a shell command, taken apart.
 *
 * A substitution runs its commands like any other part of the command line, so the check judges
 * them like any other part (D12: a read-only message blocks writes, not reads). The command
 * around them keeps one word in the place of each substitution - a word that no list of reads
 * holds, so a substitution in the place of the command stays a write.
 */

/** The word that stands in the command for a substitution whose commands are judged apart. */
export const SUBSTITUTION_WORD = "__command_substitution__"

/** The commands that the substitutions run, and the command around them. */
export interface CommandSubstitutions {
  /** The command with each substitution replaced by {@link SUBSTITUTION_WORD}. */
  readonly outer: string
  /** The commands inside the substitutions; a nested substitution stays inside its command. */
  readonly inner: readonly string[]
}

/**
 * The substitutions `$(...)` and `` `...` `` of a command, outside single quotes.
 *
 * Undefined when a quote or a substitution does not close: the check cannot see what the
 * command runs.
 */
export function splitCommandSubstitutions(command: string): CommandSubstitutions | undefined {
  let outer = ""
  const inner: string[] = []
  let inDouble = false
  let index = 0
  while (index < command.length) {
    const char = command[index]
    if (char === "\\") {
      outer += command.slice(index, index + 2)
      index += 2
      continue
    }
    if (char === "'" && !inDouble) {
      const end = command.indexOf("'", index + 1)
      if (end < 0) return undefined
      outer += command.slice(index, end + 1)
      index = end + 1
      continue
    }
    if (char === '"') {
      inDouble = !inDouble
      outer += char
      index += 1
      continue
    }
    if (char === "$" && command[index + 1] === "(") {
      const end = closingParenthesis(command, index + 2)
      if (end === undefined) return undefined
      inner.push(command.slice(index + 2, end))
      outer += SUBSTITUTION_WORD
      index = end + 1
      continue
    }
    if (char === "`") {
      const end = command.indexOf("`", index + 1)
      if (end < 0) return undefined
      inner.push(command.slice(index + 1, end))
      outer += SUBSTITUTION_WORD
      index = end + 1
      continue
    }
    outer += char
    index += 1
  }
  if (inDouble) return undefined
  return { outer, inner }
}

/** The position of the parenthesis that closes a substitution opened before `start`. */
function closingParenthesis(command: string, start: number): number | undefined {
  let depth = 1
  let quote = ""
  for (let index = start; index < command.length; index += 1) {
    const char = command[index]
    if (char === "\\") {
      index += 1
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return undefined
}
