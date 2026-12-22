/**
 * The variables a shell command sets for itself.
 *
 * `S=/tmp/x; mkdir $S/a` writes below `/tmp/x`. The parts of a command are read in order, and
 * the known variables are written into the text of the parts that follow. A variable with two
 * different values, or with a value the check cannot see, stays in the text as it is: the
 * reader of the text then knows that the place is unknown.
 */

import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { shellWords } from "./command-scope.js"
import { SUBSTITUTION_WORD } from "./split-command-substitutions.js"

/** A value that is a plain word: it can stand in the text of a command without quotes. */
const PLAIN_VALUE = /^[\w@%+=:,./-]*$/
const DECLARATION = /^(?:export|local|declare|readonly|typeset)\s+(?:-\w+\s+)*/
const ASSIGNMENT_HEAD = /^([A-Za-z_]\w*)=((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|[^\s"'])*)(?:\s+|$)/
const LOOP_VARIABLE = /^(?:for|select)\s+([A-Za-z_]\w*)/
const READ_COMMAND = /^read\b(.*)$/
/** The name `mktemp` invents: only the folder around it is known. */
const TEMPORARY_NAME = "mktemp-result"

/** The variables of one command, in the order the command sets them. */
export class ShellVariables {
  /** The value of a variable; undefined when the command makes it unknowable. */
  private readonly values = new Map<string, string | undefined>([["HOME", process.env["HOME"] ?? homedir()]])

  /**
   * Write the known variables into one part of the command, and learn what the part sets.
   *
   * @param substitutions The commands of the substitutions of this part, in their order.
   */
  expandPart(part: string, substitutions: readonly string[]): string {
    const expanded = this.expand(part)
    this.learnAssignments(expanded.replace(DECLARATION, ""), substitutions)
    const loop = LOOP_VARIABLE.exec(expanded)
    if (loop) this.values.set(loop[1], undefined)
    const read = READ_COMMAND.exec(expanded)
    if (read) for (const name of shellWords(read[1])) this.values.set(name, undefined)
    return expanded
  }

  /** The text with every known variable outside single quotes replaced by its value. */
  expand(text: string): string {
    return text.replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\.|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (match, braced, bare) => {
      if (match.startsWith("'") || match.startsWith("\\")) return match
      if (match.startsWith('"')) return match.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => this.values.get(a ?? b) ?? m)
      return this.values.get(braced ?? bare) ?? match
    })
  }

  private learnAssignments(text: string, substitutions: readonly string[]): void {
    const found: [string, string][] = []
    let rest = text
    for (let match = ASSIGNMENT_HEAD.exec(rest); match; match = ASSIGNMENT_HEAD.exec(rest)) {
      found.push([match[1], match[2]])
      rest = rest.slice(match[0].length)
    }
    // `NAME=value command` sets the variable for that command alone.
    if (rest.trim() !== "") return
    let next = 0
    for (const [name, raw] of found) {
      const own = raw.split(SUBSTITUTION_WORD).length - 1
      this.learn(name, this.valueOf(raw, substitutions.slice(next, next + own)))
      next += own
    }
  }

  private learn(name: string, value: string | undefined): void {
    const changed = this.values.has(name) && this.values.get(name) !== value
    this.values.set(name, changed ? undefined : value)
  }

  private valueOf(raw: string, substitutions: readonly string[]): string | undefined {
    let value = raw.replace(/["']/g, "")
    if (substitutions.length === 1) {
      const temporary = temporaryPath(this.expand(substitutions[0]))
      if (temporary !== undefined) value = value.replace(SUBSTITUTION_WORD, temporary)
    }
    if (value.startsWith("~/")) value = join(this.values.get("HOME") ?? "~", value.slice(2))
    return PLAIN_VALUE.test(value) && !value.includes(SUBSTITUTION_WORD) ? value : undefined
  }
}

/** The path that `mktemp` answers with, as far as the command tells its folder. */
export function temporaryPath(command: string): string | undefined {
  const [name, ...args] = shellWords(command)
  if (name !== "mktemp") return undefined
  let folder: string | undefined
  let template: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-p") folder = args[++i]
    else if (args[i].startsWith("--tmpdir=")) folder = args[i].slice("--tmpdir=".length)
    else if (args[i] === "-d" || args[i] === "-q") continue
    else if (args[i].startsWith("-")) return undefined
    else template = args[i]
  }
  if (folder === undefined) folder = template === undefined ? tmpdir() : dirname(template)
  return isAbsolute(folder) && PLAIN_VALUE.test(folder) ? join(folder, TEMPORARY_NAME) : undefined
}
