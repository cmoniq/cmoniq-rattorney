/**
 * Tool & shell write detection for the Request Contract gate.
 *
 * Errs on the safe side in gated states: unknown commands, interpreters and file redirections
 * count as writes, wherever the shell runs them.
 */

import { homedir } from "node:os"
import {
  gitSubCommand,
  innerCommands,
  isShellTool,
  isWritingTool,
  readShellText,
  shellCommandOf,
  shellWords,
  SUBSTITUTION_WORD,
  takeRedirections,
  type ShellText,
} from "@cmoniq/cmoniq-ide-adapter"
import { commandScope, partsWithDirectory, resolveInDirectory } from "./command-scope.js"
import { commandChangesSomething } from "./write-detect-commands.js"

export { commandChangesSomething, isRattorneySelfCommand, isRattorneyWorkCommand } from "./write-detect-commands.js"

export const FILE_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "glob",
  "grep",
  "grep_search",
  "find_by_name",
  "list",
  "list_dir",
  "ls",
  "websearch",
  "search_web",
  "webfetch",
  "read_url_content",
  "skill",
  "todoread",
  "question",
  "ask_question",
])
export const CONTEXT_TOOLS = new Set(["prune", "compress", "distill", "dcp_prune", "dcp_compress", "dcp_distill"])
/** IDE-only checklist/UI progress tools that never mutate workspace files or git state. */
export const UI_STATE_TOOLS = new Set(["update_steps", "update_focus"])

const MUTATING_HTTP_METHODS = new Set(["post", "put", "patch", "delete"])
const MUTATING_TOOL_PATTERN =
  /(?:^|[_-])(create|update|delete|remove|write|edit|patch|put|post|set|add|assign|close|reopen|deploy|publish|merge|push|commit)(?:$|[_-])/i

export function toolChangesSomething(tool: string, input: Record<string, unknown>): boolean {
  const normalized = tool.trim().toLowerCase()
  if (isWritingTool(tool)) return true
  if (FILE_READ_TOOLS.has(normalized) || CONTEXT_TOOLS.has(normalized) || UI_STATE_TOOLS.has(normalized)) return false
  if (isShellTool(tool)) return commandChangesSomething(shellCommandOf(input))
  const method = typeof input.method === "string" ? input.method.trim().toLowerCase() : ""
  if (method) return MUTATING_HTTP_METHODS.has(method)
  if (tool.includes("_") || tool.includes("-")) {
    return MUTATING_TOOL_PATTERN.test(tool)
  }
  return false
}

export const COMMANDS_WITH_ALL_PATHS = new Set([
  "touch", "mkdir", "rmdir", "rm", "unlink", "truncate", "tee", "shred", "chmod", "chown", "mv",
])
/** The commands whose first operand is a mode or an owner, not a path. */
export const COMMANDS_WITH_LEADING_MODE = new Set(["chmod", "chown"])
export const COMMANDS_WITH_LAST_PATH = new Set(["cp", "install", "ln", "patch"])
const GIT_COMMANDS_WITH_PATHS = new Set(["checkout"])
/** `git restore` flags whose value occupies the next token. */
const GIT_RESTORE_VALUE_FLAGS = new Set(["-s", "--source", "--conflict"])

/**
 * Target paths of `git restore` when it pulls files from a non-HEAD `--source` ref.
 *
 * Plain `git restore` (and `--source=HEAD`) only reverts local edits back to the index or
 * committed HEAD state, so it is exempt from requirement write gating.
 */
function gitRestoreWritePaths(rest: readonly string[]): string[] {
  let source: string | undefined
  const positional: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === "--") {
      return source && source !== "HEAD" ? rest.slice(i + 1).filter((p) => !p.startsWith("-")) : []
    }
    if (arg.startsWith("--source=")) {
      source = arg.slice("--source=".length)
      continue
    }
    if (arg.startsWith("-s") && arg.length > 2) {
      source = arg.slice(2)
      continue
    }
    if (GIT_RESTORE_VALUE_FLAGS.has(arg)) {
      const value = rest[i + 1]
      if ((arg === "-s" || arg === "--source") && value !== undefined) source = value
      i += 1
      continue
    }
    if (arg.startsWith("-")) continue
    positional.push(arg)
  }
  return source && source !== "HEAD" ? positional : []
}

/**
 * The variables the command itself sets: `NAME=value` and `export NAME=value`.
 *
 * The assignments are read from the whole command: a variable that one part of the command
 * sets is known to the parts that follow it.
 */
function assignmentsOf(command: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const word of shellWords(command)) {
    const match = word.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    // The separator of the command may have stuck to the value: `EX=out.txt;` sets out.txt.
    if (match) vars.set(match[1], match[2].replace(/;+$/, ""))
  }
  return vars
}

/**
 * The file a command names, with the variables of the command resolved.
 *
 * A target that still holds an unknown variable or the output of a command names no file the
 * record can hold: the word of the command is not a path, so the command contributes nothing.
 */
function resolveTarget(raw: string, vars: Map<string, string>): string | undefined {
  let out = raw
  const home = vars.get("HOME") ?? process.env["HOME"] ?? homedir()
  if (out === "~") {
    out = home
  } else if (out.startsWith("~/")) {
    out = `${home}/${out.slice(2)}`
  }
  for (let round = 0; round < 3; round++) {
    const next = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name: string) => {
      const value = vars.get(name) ?? (name === "HOME" ? home : undefined)
      return value === undefined ? whole : value
    })
    if (next === out) break
    out = next
  }
  return out.includes(SUBSTITUTION_WORD) || /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(out) ? undefined : out
}

function addWrittenPath(out: string[], raw: string): void {
  const value = raw.trim()
  if (!value || value.startsWith("/dev/")) return
  if (!out.includes(value)) out.push(value)
}

/**
 * Extract target file paths a mutating tool call writes (for cross-session scope tracking).
 *
 * The paths name files, not the words of the command: a target that holds a variable is
 * resolved from the assignments of the command, and a target that stays unresolved names no
 * file. A command that moves a file names both the file it takes and the file it puts.
 *
 * A path of a shell command is placed in the directory the command runs in: `cd sub && rm file`
 * writes `sub/file`, and the record has to name that file rather than the `file` of the root.
 * The directory of the session is the base; without it the paths stay as the command wrote them.
 */
export function extractWrittenPaths(
  tool: string,
  input: Record<string, unknown>,
  cwd?: string,
): string[] {
  const normalized = tool.trim().toLowerCase()
  if (FILE_READ_TOOLS.has(normalized) || CONTEXT_TOOLS.has(normalized) || UI_STATE_TOOLS.has(normalized)) return []
  if (isShellTool(tool)) {
    const command = shellCommandOf(input)
    const out: string[] = []
    // A command nobody can read whole still shows the files it names.
    addShellPaths(out, readShellText(command) ?? { text: command, inner: [], heredocs: [] }, cwd, new Map())
    return out
  }
  for (const key of ["filePath", "path", "file_path", "Path", "TargetFile"]) {
    const val = input[key]
    if (typeof val === "string" && val.trim().length > 0) return [val.trim()]
  }
  return []
}

/** Add the files that a shell command writes: redirections in the shell directory, command outputs in the command directory. */
function addShellPaths(out: string[], read: ShellText, cwd: string | undefined, outerVars: ReadonlyMap<string, string>): void {
  const vars = new Map([...outerVars, ...assignmentsOf(read.text)])
  for (const part of partsWithDirectory(read, cwd)) {
    for (const inner of innerCommands(part)) addShellPaths(out, inner, part.shellDir, vars)
    const { command, targets } = takeRedirections(part.text) ?? { command: part.text, targets: [] }
    for (const raw of targets) {
      const target = resolveTarget(raw, vars)
      if (target) addWrittenPath(out, resolveInDirectory(part.shellDir, target))
    }
    for (const raw of namedOutputs(command)) {
      const target = resolveTarget(raw, vars)
      if (target) addWrittenPath(out, resolveInDirectory(part.dir, target))
    }
  }
}

/** The words of a command that name the files it writes. */
function namedOutputs(command: string): string[] {
  const { name, args } = commandScope(shellWords(command))
  const operands = args.filter((arg) => !arg.startsWith("-"))
  const paths = COMMANDS_WITH_LEADING_MODE.has(name) ? operands.slice(1) : operands
  if (COMMANDS_WITH_ALL_PATHS.has(name)) return paths
  if (COMMANDS_WITH_LAST_PATH.has(name) || (name === "sed" && args.some((arg) => arg.startsWith("-i")))) return paths.slice(-1)
  if (name === "dd") return args.filter((arg) => arg.startsWith("of=")).slice(0, 1).map((arg) => arg.slice(3))
  if (name === "sort") {
    const flag = args.indexOf("-o")
    const target = flag >= 0 ? args[flag + 1] : args.find((arg) => arg.startsWith("--output="))?.slice("--output=".length)
    return target ? [target] : []
  }
  if (name === "git") {
    const { sub, rest } = gitSubCommand(args)
    if (sub === "restore") return gitRestoreWritePaths(rest)
    const separator = args.indexOf("--")
    if (separator >= 0 && GIT_COMMANDS_WITH_PATHS.has(sub ?? "")) {
      return args.slice(separator + 1).filter((arg) => !arg.startsWith("-"))
    }
  }
  return []
}
