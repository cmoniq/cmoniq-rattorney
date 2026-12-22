/** The redirections of one shell command, taken out of its text. */

/** A command without its redirections. */
export interface TakenRedirections {
  /** The command without the redirections. */
  readonly command: string
  /** The files the output goes to, without quotes. */
  readonly targets: readonly string[]
  /** How many heredocs feed the command. */
  readonly heredocs: number
}

const OPERATOR = /^(?:(\d*|&)(>>|>\||>&|>)|(\d*)(<<<|<<-|<<|<&|<))\s*/
const WORD = /^(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\.|[^\s"'<>\\])+/

/** Take the redirections out; undefined when one of them has a form the check does not know. */
export function takeRedirections(text: string): TakenRedirections | undefined {
  const targets: string[] = []
  let heredocs = 0
  let command = ""
  let i = 0
  while (i < text.length) {
    const quoted = /^(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S])/.exec(text.slice(i))
    if (quoted) {
      command += quoted[0]
      i += quoted[0].length
      continue
    }
    // A digit belongs to the redirection only when it starts a word: `a1>x` writes the word `a1`.
    const startsWord = i === 0 || /[\s"')]/.test(text[i - 1])
    const operator = startsWord || /[<>&]/.test(text[i]) ? OPERATOR.exec(text.slice(i)) : null
    if (!operator) {
      command += text[i++]
      continue
    }
    i += operator[0].length
    const word = WORD.exec(text.slice(i))
    // `<(...)` and `>(...)` run a command of their own.
    if (!word || word[0].startsWith("(")) return undefined
    i += word[0].length
    const target = word[0].replace(/["']/g, "")
    if (operator[4] === "<<" || operator[4] === "<<-") heredocs += 1
    if (operator[2] === ">&" && /^(?:\d+|-)$/.test(target)) continue
    if (operator[2]) targets.push(target)
  }
  return { command: command.trim(), targets, heredocs }
}
