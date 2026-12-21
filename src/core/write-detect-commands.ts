/**
 * The judgement of a shell command: does it change something?
 *
 * The command is judged by what it does: the reads of the ecosystem's tools, the help of a
 * command, a loop of reads, a wrapped read. Everything the check cannot see into - the
 * interpreters, the tools that reach out, the commands it does not know - stays a write.
 */

import { shellWords } from "./command-scope.js"
import { splitCommandSubstitutions } from "./split-command-substitutions.js"
import {
  ASSIGNMENT,
  COMMAND_WRITE_FORMS,
  GIT_GLOBAL_FLAGS_WITH_VALUE,
  GIT_WRITE_FORMS,
  HELP_FLAGS,
  KNOWN_WRITE_COMMANDS,
  LOOP_BODY_START,
  LOOP_END,
  LOOP_START,
  RATTORNEY_READ_VERBS,
  READ_ONLY_COMMANDS,
  READ_ONLY_GIT,
  READ_ONLY_REQCOON,
  WRAPPER_COMMANDS,
  WRAPPER_VALUE_FLAGS,
} from "./write-detect-allow-list.js"

/** Whether a shell command contains command substitution (`...` or `$(...)`) outside single quotes. */
export function hasCommandSubstitution(command: string): boolean {
  const withoutSingleQuotes = command.replace(/'[^']*'/g, "''")
  return withoutSingleQuotes.includes("`") || withoutSingleQuotes.includes("$(")
}

export function stripQuotes(command: string): string {
  return command.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""')
}

export function splitCommands(command: string): string[] {
  return stripQuotes(command)
    .split(/\n|&&|\|\||;|\|/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export function redirectsToFile(command: string): boolean {
  const bare = stripQuotes(command).replace(/\d?>\/dev\/null/g, "").replace(/\d?>&/g, "")
  return /(^|\s)\d?>>?/.test(bare)
}

interface PendingHeredoc {
  readonly delimiter: string
  readonly stripTabs: boolean
  readonly quoted: boolean
}

/** Extract heredoc openers on one shell command line outside single/double quotes. */
function extractLineHeredocs(line: string): { ok: true; specs: PendingHeredoc[] } | { ok: false } {
  const specs: PendingHeredoc[] = []
  let quote = ""
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        i++
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "\\" && i + 1 < line.length) {
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      const rest = line.slice(i + 2)
      const match = rest.match(/^(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))/)
      if (!match) return { ok: false }
      specs.push({
        stripTabs: Boolean(match[1]),
        delimiter: match[2] ?? match[3] ?? match[4],
        quoted: Boolean(match[2] ?? match[3]),
      })
      i += 1 + match[0].length
    }
  }
  return { ok: true, specs }
}

/**
 * Strip closed heredoc bodies so multiline `--stdin <<'EOF'` payloads can be checked by their
 * command lines alone. Unclosed heredocs or command substitutions inside unquoted heredocs fail closed.
 */
function stripHeredocsForSelfCommand(command: string): { ok: true; headerOnly: string } | { ok: false } {
  if (!command.includes("<<")) return { ok: true, headerOnly: command }
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const extracted = extractLineHeredocs(line)
    if (!extracted.ok) return { ok: false }
    kept.push(line)
    i++
    for (const hd of extracted.specs) {
      let closed = false
      while (i < lines.length) {
        const bodyLine = lines[i]
        i++
        const candidate = hd.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine
        if (candidate === hd.delimiter) {
          closed = true
          break
        }
        if (!hd.quoted && hasCommandSubstitution(bodyLine)) return { ok: false }
      }
      if (!closed) return { ok: false }
    }
  }
  return { ok: true, headerOnly: kept.join("\n") }
}

/**
 * Whether a shell command is purely a `rattorney` request-contract command.
 *
 * The CLI is how the agent records its reading, question, or validation, so `rattorney request ...`
 * and `rattorney charter ...` commands are never blocked by the request-contract gate.
 */
export function isRattorneySelfCommand(command: string): boolean {
  const stripped = stripHeredocsForSelfCommand(command)
  if (!stripped.ok) return false
  if (hasCommandSubstitution(stripped.headerOnly) || redirectsToFile(stripped.headerOnly)) return false
  const parts = splitCommands(stripped.headerOnly)
  if (parts.length === 0) return false
  let sawRattorney = false
  for (const part of parts) {
    const tokens = part.split(/\s+/)
    let idx = 0
    while (idx < tokens.length && ASSIGNMENT.test(tokens[idx])) idx++
    const bin = tokens[idx]?.replace(/^.*\//, "") ?? ""
    if (bin === "true" || bin === "false") {
      if (tokens.length - idx > 1) return false
      continue
    }
    if (bin !== "rattorney") return false
    const group = tokens[idx + 1] ?? ""
    if (group !== "request" && group !== "charter" && group !== "store") return false
    sawRattorney = true
  }
  return sawRattorney
}

/** A command with the arguments that follow it. */
interface Invocation {
  /** The name of the command, without the path that leads to it. */
  name: string
  /** The arguments of the command, without the name. */
  args: string[]
}

/**
 * The command a line runs, with the wrappers taken off.
 *
 * The wrappers (`timeout`, `time`, `nice`, `env`) run the command that follows them, so the
 * command they wrap decides whether the line writes. `command -v` asks where a command is and
 * changes nothing.
 */
function unwrapInvocation(words: string[]): Invocation | undefined {
  let i = 0
  while (i < words.length && ASSIGNMENT.test(words[i])) i++
  while (i < words.length) {
    const name = words[i].slice(words[i].lastIndexOf("/") + 1)
    const args = words.slice(i + 1)
    if (!WRAPPER_COMMANDS.has(name)) return { name, args }
    if (name === "command" && args.some((a) => a === "-v" || a === "-V")) return { name, args }
    const valueFlags = WRAPPER_VALUE_FLAGS[name] ?? new Set<string>()
    let j = 0
    while (j < args.length && args[j].startsWith("-")) {
      j += valueFlags.has(args[j]) ? 2 : 1
    }
    // The duration of a timeout stands between the wrapper and the command it runs.
    if (name === "timeout" && j < args.length && /^\d+(\.\d+)?[smh]?$/.test(args[j])) j++
    while (j < args.length && ASSIGNMENT.test(args[j])) j++
    i += 1 + j
  }
  return undefined
}

/** The sub-command of git, with the flags that stand before it left out. */
export function gitSubCommand(args: string[]): { sub?: string; rest: string[] } {
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (GIT_GLOBAL_FLAGS_WITH_VALUE.has(arg)) {
      i += 2
      continue
    }
    if (arg === "--no-pager" || (arg.startsWith("--") && arg.includes("="))) {
      i += 1
      continue
    }
    break
  }
  return { sub: args[i], rest: args.slice(i + 1) }
}

/**
 * Whether a git command writes.
 *
 * The flags that stand before the sub-command (`-C`, `-c`, `--no-pager`) are read past: the
 * sub-command decides. `git worktree list` reads, the other forms of `worktree` write.
 */
function gitWrites(args: string[]): boolean {
  const { sub, rest } = gitSubCommand(args)
  if (sub === undefined) return true
  if (HELP_FLAGS.has(sub)) return false
  if (READ_ONLY_GIT.has(sub)) return false
  if (sub === "worktree") return rest[0] !== "list"
  const form = GIT_WRITE_FORMS[sub]
  if (form) return form(rest)
  return true
}

/**
 * Whether a rattorney command writes: only the verbs that read are reads.
 *
 * A group the check does not know writes, because a new verb of the CLI may change the store.
 */
function rattorneyWrites(args: string[]): boolean {
  if (args.length === 0) return false
  if (args.some((arg) => HELP_FLAGS.has(arg))) return false
  const group = args[0]
  const readVerbs = RATTORNEY_READ_VERBS[group]
  if (!readVerbs) return true
  const verb = args[1]
  if (verb === undefined) return false
  return !readVerbs.has(verb)
}

/** Whether a reqcoon command writes: only the verbs that read are reads. */
function reqcoonWrites(args: string[]): boolean {
  const verb = args[0]
  if (verb === undefined) return !args.some((a) => HELP_FLAGS.has(a))
  if (HELP_FLAGS.has(verb)) return false
  return !READ_ONLY_REQCOON.has(verb)
}

/**
 * Whether a sed command writes.
 *
 * `sed -i` edits the file it reads; without it the file only travels to the output.
 */
function sedWrites(args: string[]): boolean {
  return args.some((a) => a === "-i" || a.startsWith("-i.") || a.startsWith("--in-place"))
}

/**
 * Whether an awk command writes.
 *
 * An awk program writes a file when it redirects its output into one; the redirection hides in
 * the text of the program, so it is looked for there.
 */
function awkWrites(args: string[]): boolean {
  return args.some((a) => a.includes(">") || a.includes("system("))
}

/**
 * The commands of a shell line, split at the separators of the shell.
 *
 * The quotes are kept: a redirection that hides in the program of an awk only shows when the
 * quotes stay.
 */
function splitCommandParts(command: string): string[] {
  const parts: string[] = []
  let current = ""
  let quote = ""
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      current += ch
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[i + 1]
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      current += ch
      continue
    }
    if (ch === ";" || ch === "\n") {
      parts.push(current)
      current = ""
      continue
    }
    if (ch === "&" && command[i + 1] === "&") {
      parts.push(current)
      current = ""
      i++
      continue
    }
    if (ch === "|") {
      if (command[i + 1] === "|") i++
      parts.push(current)
      current = ""
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}

/** A part of a command without the brackets that group it. */
function cleanPart(part: string): string {
  const stripped = part.replace(/^[({]+\s*/, "").trim()
  if (/[({]/.test(stripped)) return stripped
  return stripped.replace(/\s*[)}]+$/, "").trim()
}

/** The body of a loop without the keyword that opens it. */
function stripLoopBodyStart(part: string): string {
  return part.replace(LOOP_BODY_START, "").trim()
}

/**
 * The commands of a shell line, with the body of a loop in place of the loop.
 *
 * The body of a loop is judged by its own commands: a loop that only reads, reads.
 */
function commandsOf(command: string): string[] {
  const parts = splitCommandParts(command)
  const out: string[] = []
  let i = 0
  while (i < parts.length) {
    const part = cleanPart(parts[i])
    if (LOOP_START.test(part)) {
      const body: string[] = []
      let j = i + 1
      let closed = false
      for (; j < parts.length; j++) {
        const candidate = cleanPart(parts[j])
        if (LOOP_END.test(candidate)) {
          closed = true
          break
        }
        body.push(candidate)
      }
      out.push(...commandsOf(body.map(stripLoopBodyStart).join("; ")))
      i = closed ? j + 1 : j
      continue
    }
    if (part.length > 0) out.push(part)
    i++
  }
  return out
}

/** Whether a command writes. */
export function commandWrites(command: string): boolean {
  if (redirectsToFile(command)) return true
  const invocation = unwrapInvocation(shellWords(command))
  if (!invocation) return false
  const { name, args } = invocation
  if (name === "command") return false
  if (KNOWN_WRITE_COMMANDS.has(name)) return true
  if (name === "git") return gitWrites(args)
  if (name === "rattorney") return rattorneyWrites(args)
  if (name === "reqcoon") return reqcoonWrites(args)
  if (name === "sed") return sedWrites(args)
  if (name === "awk") return awkWrites(args)
  const form = COMMAND_WRITE_FORMS[name]
  if (form) return form(args)
  if (READ_ONLY_COMMANDS.has(name)) return false
  // A command the check does not know and that only asks for help changes nothing.
  return !args.some((a) => HELP_FLAGS.has(a))
}

export function commandChangesSomething(command: string): boolean {
  if (isRattorneySelfCommand(command)) return false
  if (hasCommandSubstitution(command)) {
    // A substitution runs its commands: they are judged like the command around them.
    const substitutions = splitCommandSubstitutions(command)
    // A substitution that does not close runs what the check cannot see.
    if (!substitutions) return true
    return substitutions.inner.some(commandChangesSomething) || commandChangesSomething(substitutions.outer)
  }
  return commandsOf(command).some((part) => commandWrites(part))
}
