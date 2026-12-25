/**
 * Tool & shell write detection for the Request Contract gate.
 *
 * Errs on the safe side in gated states: unknown commands, interpreters, file redirections,
 * and shell command substitutions outside single quotes count as writes.
 */

import { homedir } from "node:os"
import { commandScope, partsWithDirectory, resolveInDirectory, shellWords } from "./command-scope.js"
import { takeRedirections } from "./shell-redirections.js"
import { commandChangesSomething, gitSubCommand, stripClosedHeredocs } from "./write-detect-commands.js"

export {
  commandChangesSomething,
  commandWrites,
  hasCommandSubstitution,
  isRattorneySelfCommand,
  redirectsToFile,
  splitCommands,
  stripQuotes,
} from "./write-detect-commands.js"

export const FILE_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "patch",
  "multiedit",
  "apply_patch",
  "notebookedit",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
])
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
export const UI_STATE_TOOLS = new Set(["update_steps"])
export const SHELL_TOOLS = new Set(["shell", "bash", "run_command"])

const MUTATING_HTTP_METHODS = new Set(["post", "put", "patch", "delete"])
const MUTATING_TOOL_PATTERN =
  /(?:^|[_-])(create|update|delete|remove|write|edit|patch|put|post|set|add|assign|close|reopen|deploy|publish|merge|push|commit)(?:$|[_-])/i

export function shellCommandOf(input: Record<string, unknown>): string {
  if (typeof input.command === "string") return input.command
  if (typeof input.CommandLine === "string") return input.CommandLine
  return ""
}

export function toolChangesSomething(tool: string, input: Record<string, unknown>): boolean {
  const normalized = tool.trim().toLowerCase()
  if (FILE_WRITE_TOOLS.has(normalized)) return true
  if (FILE_READ_TOOLS.has(normalized) || CONTEXT_TOOLS.has(normalized) || UI_STATE_TOOLS.has(normalized)) return false
  if (SHELL_TOOLS.has(normalized)) {
    return commandChangesSomething(shellCommandOf(input))
  }
  const method = typeof input.method === "string" ? input.method.trim().toLowerCase() : ""
  if (method) return MUTATING_HTTP_METHODS.has(method)
  if (tool.includes("_") || tool.includes("-")) {
    return MUTATING_TOOL_PATTERN.test(tool)
  }
  return false
}

export const COMMANDS_WITH_ALL_PATHS = new Set([
  "touch", "mkdir", "rmdir", "rm", "truncate", "tee", "shred", "chmod", "chown", "mv",
])
/** The commands whose first operand is a mode or an owner, not a path. */
export const COMMANDS_WITH_LEADING_MODE = new Set(["chmod", "chown"])
export const COMMANDS_WITH_LAST_PATH = new Set(["cp", "install", "ln", "patch"])
const GIT_COMMANDS_WITH_PATHS = new Set(["checkout", "restore"])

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
 * A target that still holds an unknown variable names no file the record can hold: the word
 * of the command is not a path, so the command contributes nothing.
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
  return /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(out) ? undefined : out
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
  if (SHELL_TOOLS.has(normalized)) {
    const rawCommand = shellCommandOf(input)
    const stripped = stripClosedHeredocs(rawCommand, { failOnUnquotedSubst: false })
    const command = stripped.ok ? stripped.headerOnly : rawCommand
    const vars = assignmentsOf(command)
    const out: string[] = []
    for (const part of partsWithDirectory(command, cwd)) {
      // `<( ... )` reads the output of a command: it is no redirection of this one.
      const text = part.text.replace(/(^|\s)<\(/g, "$1$(")
      const { command: withoutRedirections, targets } = takeRedirections(text) ?? { command: text, targets: [] }
      for (const raw of targets) {
        const target = resolveTarget(raw, vars)
        if (target) addWrittenPath(out, resolveInDirectory(part.dir, target))
      }
      const words = shellWords(withoutRedirections)
      if (words.length === 0) continue
      const { name, args } = commandScope(words)
      const operands = args.filter((a) => !a.startsWith("-"))
      const rawPaths = COMMANDS_WITH_LEADING_MODE.has(name) ? operands.slice(1) : operands
      if (COMMANDS_WITH_ALL_PATHS.has(name)) {
        for (const raw of rawPaths) {
          const resolved = resolveTarget(raw, vars)
          if (resolved) addWrittenPath(out, resolveInDirectory(part.dir, resolved))
        }
      } else if (COMMANDS_WITH_LAST_PATH.has(name) && rawPaths.length > 0) {
        const last = resolveTarget(rawPaths[rawPaths.length - 1], vars)
        if (last) addWrittenPath(out, resolveInDirectory(part.dir, last))
      } else if (name === "sed" && args.some((a) => a.startsWith("-i")) && rawPaths.length > 0) {
        const last = resolveTarget(rawPaths[rawPaths.length - 1], vars)
        if (last) addWrittenPath(out, resolveInDirectory(part.dir, last))
      } else if (name === "dd") {
        const target = args.find((a) => a.startsWith("of="))
        if (target) addWrittenPath(out, resolveInDirectory(part.dir, target.slice(3)))
      } else if (name === "sort") {
        const flag = args.indexOf("-o")
        const inline = args.find((a) => a.startsWith("--output="))
        const target = flag >= 0 ? args[flag + 1] : inline?.slice("--output=".length)
        if (target) addWrittenPath(out, resolveInDirectory(part.dir, target))
      } else if (name === "git") {
        const { sub } = gitSubCommand(args)
        const sepIdx = args.indexOf("--")
        if (sub && GIT_COMMANDS_WITH_PATHS.has(sub) && sepIdx >= 0) {
          for (const p of args.slice(sepIdx + 1).filter((a) => !a.startsWith("-"))) {
            addWrittenPath(out, resolveInDirectory(part.dir, p))
          }
        }
      }
    }
    return out
  }
  for (const key of ["filePath", "path", "file_path", "Path", "TargetFile"]) {
    const val = input[key]
    if (typeof val === "string" && val.trim().length > 0) return [val.trim()]
  }
  return []
}
