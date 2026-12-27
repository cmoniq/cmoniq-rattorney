/**
 * Where a shell command writes.
 *
 * The checkout guard asks a narrower question than the request gate: not "does this change
 * something?", but "does this change files of the primary checkout?". Stopping a process or
 * reading a web page changes something, and no checkout is touched.
 *
 * Every part of a command answers with the places it writes to. A program the check cannot see
 * into answers with the directory it runs in, because that is where it may write.
 */

import { isAbsolute } from "node:path"
import {
  commandWrites,
  gitSubCommand,
  innerCommands,
  readShellText,
  sedWrites,
  shellWords,
  SUBSTITUTION_WORD,
  takeRedirections,
  unwrapInvocation,
  withoutKeywords,
  type HeredocBody,
  type Invocation,
  type ShellText,
} from "@cmoniq/cmoniq-ide-adapter"
import { partsWithDirectory, type ShellPart } from "./command-scope.js"
import { curlOutputs, isReadingLinter, isReadingNpm, isReadingPython, REMOTE_NAME } from "./file-outputs.js"
import { normalizeWindowsPath, resolveNormalizedPath } from "./normalize-windows-path.js"
import { ShellVariables, temporaryPath } from "./shell-variables.js"
import { COMMANDS_WITH_ALL_PATHS, COMMANDS_WITH_LAST_PATH, COMMANDS_WITH_LEADING_MODE, extractWrittenPaths } from "./write-detect.js"

/** One place a command writes to. */
export interface CheckoutEffect {
  /** The part of the command that writes there. */
  readonly part: string
  /** The path; undefined when the command does not say in which directory it runs. */
  readonly path: string | undefined
  /** Whether the path is only the known beginning of the place: `/tmp/$name` lies below `/tmp`. */
  readonly beginning: boolean
  /** Whether the check cannot see what the part writes and names its directory instead. */
  readonly opaque: boolean
}

/** The commands that change something and no file: the state of the shell, waiting, and processes. */
const FILELESS_COMMANDS = new Set([
  "exit", "export", "hash", "jobs", "kill", "killall", "local", "pgrep", "pkill", "return", "set", "shift",
  "sleep", "type", "unset", "wait",
])

/** The head of a function: its body is judged where it stands. */
const FUNCTION_HEAD = /^([A-Za-z_][\w-]*)\s*\(\)?\s*(?:\{\s*|$)/

/** What one reading of a command shares between its parts. */
interface Reading {
  readonly variables: ShellVariables
  readonly safeCommands: readonly string[]
  /** The functions the command defines, with the directory their body was judged in. */
  readonly functions: Map<string, string | undefined>
}

/** The places a shell command writes to. */
export function shellEffects(command: string, cwd: string, safeCommands: readonly string[] = []): CheckoutEffect[] {
  const read = readShellText(command)
  if (!read) return [opaqueEffect(command, cwd)]
  return effectsOf(read, cwd, { variables: new ShellVariables(), safeCommands, functions: new Map() })
}

function effectsOf(read: ShellText, dir: string | undefined, reading: Reading): CheckoutEffect[] {
  const definitions: (string | undefined)[] = []
  const parts = partsWithDirectory(read, dir, (part) => {
    const command = withoutKeywords(reading.variables.expandPart(part))
    const head = FUNCTION_HEAD.exec(command)
    definitions.push(head?.[1])
    return head ? withoutKeywords(command.slice(head[0].length)) : command
  })
  parts.forEach((part, index) => {
    const name = definitions[index]
    if (name !== undefined) reading.functions.set(name, part.dir)
  })
  return parts.flatMap((part) => [
    ...innerCommands(part).flatMap((inner) => effectsOf(inner, part.shellDir, reading)),
    ...partEffects(part, reading),
  ])
}

function partEffects({ text, dir, shellDir, heredocs }: ShellPart, reading: Reading): CheckoutEffect[] {
  const taken = takeRedirections(text)
  if (!taken) {
    return dir === shellDir ? [opaqueEffect(text, shellDir)] : [opaqueEffect(text, shellDir), opaqueEffect(text, dir)]
  }
  const redirected = taken.targets.flatMap((target) => placeEffect(text, target, shellDir))
  const invocation = unwrapInvocation(shellWords(taken.command))
  if (!invocation) return redirected
  // A function was judged with its body, as long as it is called in the same directory.
  if (reading.functions.has(invocation.name) && reading.functions.get(invocation.name) === dir) return redirected
  return [...redirected, ...invocationEffects(taken.command, invocation, dir, reading.safeCommands, heredocs.at(-1))]
}

function invocationEffects(
  command: string,
  invocation: Invocation,
  dir: string | undefined,
  safeCommands: readonly string[],
  heredoc?: HeredocBody,
): CheckoutEffect[] {
  const { name, args } = invocation
  if (name === "rattorney" || safeCommands.includes(name) || FILELESS_COMMANDS.has(name)) return []
  const operands = args.filter((arg) => !arg.startsWith("-"))
  const place = (words: readonly string[]) => words.flatMap((word) => placeEffect(command, word, dir))
  if (COMMANDS_WITH_ALL_PATHS.has(name)) return place(operands.slice(COMMANDS_WITH_LEADING_MODE.has(name) ? 1 : 0))
  // `patch` writes the files its patch names, so its operands do not tell.
  if (COMMANDS_WITH_LAST_PATH.has(name) && name !== "patch" && operands.length > 1 && !args.some((arg) => /^(?:-\w*t|--target)/.test(arg))) {
    return place(operands.slice(-1))
  }
  if (name === "mktemp") {
    const temporary = temporaryPath(command)
    return temporary === undefined ? [opaqueEffect(command, dir)] : place([temporary])
  }
  if (name === "dd" || name === "sort") {
    const outputs = extractWrittenPaths("shell", { command })
    if (outputs.length > 0) return place(outputs)
  }
  if (name === "curl") {
    const outputs = curlOutputs(args)
    return outputs ? outputs.flatMap((out) => (out === REMOTE_NAME ? [opaqueEffect(command, dir)] : place([out]))) : [opaqueEffect(command, dir)]
  }
  if (name === "sed" && sedWrites(args) && !args.some((arg) => /^(?:-\w*[ef]|--expression|--file)/.test(arg)) && operands.length > 1) {
    return place(operands.slice(1))
  }
  if (name === "xargs") return xargsEffects(command, args, dir, safeCommands)
  if (name === "npm" && isReadingNpm(args)) return []
  if (isReadingLinter(name, args)) return []
  if ((name === "python" || name === "python3") && isReadingPython(command, args, heredoc)) return []
  if (name === "git" && isCheckoutNeutralGit(args)) return []
  return commandWrites(command) ? [opaqueEffect(command, dir)] : []
}

/** `git fetch` moves only remote branches, which all worktrees share; `clean -n` only lists. */
function isCheckoutNeutralGit(args: string[]): boolean {
  const { sub, rest } = gitSubCommand(args)
  // A refspec with a colon writes a local branch.
  if (sub === "fetch") return !rest.some((arg) => arg.includes(":") && !arg.includes("://") && !arg.includes("@"))
  return sub === "clean" && rest.some((arg) => arg === "--dry-run" || /^-[a-z]*n/.test(arg))
}

/** `xargs` runs a command on words nobody sees here: a command that writes files is opaque. */
function xargsEffects(command: string, args: string[], dir: string | undefined, safeCommands: readonly string[]): CheckoutEffect[] {
  let i = 0
  while (i < args.length && args[i].startsWith("-")) i += /^-[nPILsdEa]$/.test(args[i]) ? 2 : 1
  const inner = args.slice(i)
  if (inner.length === 0) return []
  const invocation = unwrapInvocation(inner)
  if (!invocation || COMMANDS_WITH_ALL_PATHS.has(invocation.name) || COMMANDS_WITH_LAST_PATH.has(invocation.name)) {
    return [opaqueEffect(command, dir)]
  }
  return invocationEffects(inner.join(" "), invocation, dir, safeCommands)
}

function opaqueEffect(part: string, dir: string | undefined): CheckoutEffect {
  return { part, path: dir, beginning: false, opaque: true }
}

/** What the check cannot turn into a path: a variable, a pattern, or the output of a command. */
const UNKNOWN_PIECE = new RegExp(`[$*?[{~]|${SUBSTITUTION_WORD}`)

/** The place a word of a command names. */
function placeEffect(part: string, word: string, dir: string | undefined): CheckoutEffect[] {
  if (word === "" || word === "-" || word.startsWith("/dev/")) return []
  const normalizedWord = normalizeWindowsPath(word)
  const expanded = normalizedWord.startsWith("~/") ? new ShellVariables().expand(`$HOME${normalizedWord.slice(1)}`) : normalizedWord
  const unknownAt = expanded.search(UNKNOWN_PIECE)
  const known = unknownAt < 0 ? expanded : expanded.slice(0, expanded.lastIndexOf("/", unknownAt) + 1)
  // Behind an unknown piece, `..` can lead out of the beginning that is known.
  if (unknownAt >= 0 && (known === "" || expanded.slice(unknownAt).includes(".."))) return [opaqueEffect(part, dir)]
  if (!isAbsolute(known) && dir === undefined) return [opaqueEffect(part, dir)]
  return [{ part, path: resolveNormalizedPath(dir ?? "/", known), beginning: unknownAt >= 0, opaque: false }]
}
