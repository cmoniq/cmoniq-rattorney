/**
 * Where a shell command writes, distinguishing known mutations (`"write"`) from opaque or
 * unrecognized commands (`"uncertain"`) while letting proven reads pass (`[]`).
 *
 * The checkout guard asks a narrower question than the request gate: not "does this change
 * something?", but "does this change files of the primary checkout?". Stopping a process or
 * reading a web page changes something, and no checkout is touched.
 */

import { isAbsolute } from "node:path"
import {
  classifyCommand,
  classifySed,
  gitSubCommand,
  innerCommands,
  readShellText,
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
import { isMainPullGit } from "./checkout-main-pull.js"
import {
  classifySshForCheckout,
  curlOutputs,
  isReadingJsPackageQuery,
  isReadingLinter,
  isReadingPython,
  isVersionOrHelpProbe,
  REMOTE_NAME,
} from "./file-outputs.js"
import { normalizeWindowsPath, resolveNormalizedPath } from "./normalize-windows-path.js"
import { ShellVariables, temporaryPath } from "./shell-variables.js"
import { COMMANDS_WITH_ALL_PATHS, COMMANDS_WITH_LAST_PATH, COMMANDS_WITH_LEADING_MODE, extractWrittenPaths } from "./write-detect.js"

/** Non-read effect class emitted for a checkout-targeting command part. */
export type CheckoutEffectClass = "write" | "uncertain"

/** One place a command writes to (or may write to when `classification === "uncertain"`). */
export interface CheckoutEffect {
  /** The part of the command that writes there. */
  readonly part: string
  /** The path; undefined when the command does not say in which directory it runs. */
  readonly path: string | undefined
  /** Whether the path is only the known beginning of the place: `/tmp/$name` lies below `/tmp`. */
  readonly beginning: boolean
  /** Explicit 3-class effect kind (`"write"` for known mutations, `"uncertain"` for opaque/unknown). */
  readonly classification: CheckoutEffectClass
  /** Whether the check cannot see what the part writes and names its directory instead (`classification === "uncertain"`). */
  readonly opaque: boolean
}

/** The commands that change something and no file: the state of the shell, waiting, and processes. */
const FILELESS_COMMANDS = new Set([
  "exit", "export", "hash", "jobs", "kill", "killall", "local", "pgrep", "pkill", "return", "set", "shift",
  "sleep", "type", "unset", "wait",
])

/** The head of a function: its body is judged where it stands. */
const FUNCTION_HEAD = /^([A-Za-z_][\w-]*)\s*\(\)?\s*(?:\{\s*|$)/

/** Branch value or lazy resolver for the primary checkout's current branch. */
export type PrimaryBranchSource = string | (() => string | undefined)

/** Optional checkout context used when judging shell effects. */
export interface ShellEffectsOptions {
  /** Current branch of the primary checkout (e.g. `"main"`), or a lazy resolver, when known. */
  readonly primaryBranch?: PrimaryBranchSource | undefined
}

/** What one reading of a command shares between its parts. */
interface Reading {
  readonly variables: ShellVariables
  readonly safeCommands: readonly string[]
  /** Current branch of the primary checkout, or lazy resolver, when known. */
  readonly primaryBranch: PrimaryBranchSource | undefined
  /** The functions the command defines, with the directory their body was judged in. */
  readonly functions: Map<string, string | undefined>
}

/** The places a shell command writes to (empty when strictly proven read-only for the checkout). */
export function shellEffects(
  command: string,
  cwd: string,
  safeCommands: readonly string[] = [],
  options?: ShellEffectsOptions,
): CheckoutEffect[] {
  const read = readShellText(command)
  if (!read) return [uncertainEffect(command, cwd)]
  return effectsOf(read, cwd, {
    variables: new ShellVariables(),
    safeCommands,
    primaryBranch: options?.primaryBranch,
    functions: new Map(),
  })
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
    return dir === shellDir ? [uncertainEffect(text, shellDir)] : [uncertainEffect(text, shellDir), uncertainEffect(text, dir)]
  }
  const redirected = taken.targets.flatMap((target) => placeEffect(text, target, shellDir))
  const invocation = unwrapInvocation(shellWords(taken.command))
  if (!invocation) return redirected
  // A function was judged with its body, as long as it is called in the same directory.
  if (reading.functions.has(invocation.name) && reading.functions.get(invocation.name) === dir) return redirected
  return [...redirected, ...invocationEffects(taken.command, invocation, dir, reading, heredocs.at(-1))]
}

function invocationEffects(
  command: string,
  invocation: Invocation,
  dir: string | undefined,
  reading: Reading,
  heredoc?: HeredocBody,
): CheckoutEffect[] {
  const { name, args } = invocation
  const { safeCommands } = reading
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
    return temporary === undefined ? [uncertainEffect(command, dir)] : place([temporary])
  }
  if (name === "dd" || name === "sort") {
    const outputs = extractWrittenPaths("shell", { command })
    if (outputs.length > 0) return place(outputs)
  }
  if (name === "curl") {
    const outputs = curlOutputs(args)
    if (!outputs) return [uncertainEffect(command, dir)]
    return outputs.flatMap((out) => (out === REMOTE_NAME ? [knownWriteEffect(command, dir)] : place([out])))
  }
  if (name === "ssh") {
    const sshClass = classifySshForCheckout(args)
    if (sshClass === "read") return []
    return sshClass === "write" ? [knownWriteEffect(command, dir)] : [uncertainEffect(command, dir)]
  }
  if (name === "sed" && classifySed(args) === "write" && !args.some((arg) => /^(?:-\w*[ef]|--expression|--file)/.test(arg)) && operands.length > 1) {
    return place(operands.slice(1))
  }
  if (name === "xargs") return xargsEffects(command, args, dir, reading)
  if (isWslInvocation(name)) {
    const unwrapped = wslEffects(args, dir, reading)
    if (unwrapped !== undefined) return unwrapped
  }
  if (isVersionOrHelpProbe(name, args)) return []
  if (isReadingJsPackageQuery(name, args)) return []
  if (isReadingLinter(name, args)) return []
  if ((name === "python" || name === "python3") && isReadingPython(command, args, heredoc)) return []
  if (name === "git" && isCheckoutNeutralGit(args, reading.primaryBranch)) return []
  const commandClass = classifyCommand(command)
  if (commandClass === "read") return []
  return commandClass === "write" ? [knownWriteEffect(command, dir)] : [uncertainEffect(command, dir)]
}

/** `git fetch` moves only remote branches; `clean -n` only lists; pulling `main` is exempt from the primary-checkout guard. */
function isCheckoutNeutralGit(args: string[], primaryBranch: PrimaryBranchSource | undefined): boolean {
  const { sub, rest } = gitSubCommand(args)
  // A refspec with a colon writes a local branch.
  if (sub === "fetch") return !rest.some((arg) => arg.includes(":") && !arg.includes("://") && !arg.includes("@"))
  if (sub === "pull") {
    const resolvedBranch = typeof primaryBranch === "function" ? primaryBranch() : primaryBranch
    return isMainPullGit(args, resolvedBranch)
  }
  return sub === "clean" && rest.some((arg) => arg === "--dry-run" || /^-[a-z]*n/.test(arg))
}

/** WSL flags that consume the following argument and only select execution context. */
const WSL_VALUE_FLAGS = new Set(["-d", "--distribution", "-u", "--user", "--cd", "--shell-type"])
/** WSL flags that begin direct execution of the inner command without a wrapper shell. */
const WSL_DIRECT_EXEC_FLAGS = new Set(["-e", "--exec"])
/** Inner shells unwrapped when invoked strictly with safe flags and `-c <script>`. */
const WSL_INNER_SHELLS = new Set(["bash", "sh"])
/** Long flags accepted on the inner shell before `-c <script>`. */
const WSL_SAFE_SHELL_LONG_FLAGS = new Set(["--login", "--norc", "--noprofile"])
/** Short flag characters accepted on the inner shell (`-i`, `-l`, `-c`). */
const WSL_SAFE_SHELL_SHORT_CHARS = new Set(["i", "l", "c"])

function isWslInvocation(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === "wsl" || lower === "wsl.exe"
}

/**
 * Unwrap safe `wsl` / `wsl.exe` invocations so checkout-level exemptions (such as pulling `main`)
 * and directory scoping apply inside the wrapped Linux command. Returns `undefined` to fall back
 * to `classifyCommand` when flags or syntax are unrecognized.
 */
function wslEffects(args: string[], dir: string | undefined, reading: Reading): CheckoutEffect[] | undefined {
  let idx = 0
  let directExec = false
  let wslDir = dir
  while (idx < args.length) {
    const arg = args[idx]
    if (arg === "--") {
      idx += 1
      break
    }
    if (WSL_DIRECT_EXEC_FLAGS.has(arg)) {
      directExec = true
      idx += 1
      break
    }
    if (WSL_VALUE_FLAGS.has(arg)) {
      if (idx + 1 >= args.length) return undefined
      if (arg === "--cd") wslDir = resolveNormalizedPath(dir ?? "/", normalizeWindowsPath(args[idx + 1]))
      idx += 2
      continue
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      const flag = arg.slice(0, arg.indexOf("="))
      if (!WSL_VALUE_FLAGS.has(flag)) return undefined
      if (flag === "--cd") wslDir = resolveNormalizedPath(dir ?? "/", normalizeWindowsPath(arg.slice(flag.length + 1)))
      idx += 1
      continue
    }
    if (arg.startsWith("-")) return undefined
    break
  }
  const innerArgs = args.slice(idx)
  if (innerArgs.length === 0) return undefined
  const innerProgram = innerArgs[0].slice(Math.max(innerArgs[0].lastIndexOf("/"), innerArgs[0].lastIndexOf("\\")) + 1)
  if (WSL_INNER_SHELLS.has(innerProgram)) {
    const shellArgs = innerArgs.slice(1)
    let scriptIndex = -1
    for (let i = 0; i < shellArgs.length; i += 1) {
      const flag = shellArgs[i]
      if (WSL_SAFE_SHELL_LONG_FLAGS.has(flag)) continue
      if (flag.startsWith("-") && !flag.startsWith("--") && flag.length > 1) {
        let cCount = 0
        for (const ch of flag.slice(1)) {
          if (!WSL_SAFE_SHELL_SHORT_CHARS.has(ch)) return undefined
          if (ch === "c") cCount += 1
        }
        if (cCount > 1) return undefined
        if (cCount === 1) {
          scriptIndex = i + 1
          break
        }
        continue
      }
      return undefined
    }
    if (scriptIndex < 0 || scriptIndex !== shellArgs.length - 1) return undefined
    const script = shellArgs[scriptIndex]
    if (script.includes("$") || script.includes("`")) return undefined
    const innerRead = readShellText(script)
    return innerRead ? effectsOf(innerRead, wslDir, reading) : undefined
  }
  if (!directExec) return undefined
  const innerInvocation = unwrapInvocation(innerArgs)
  if (!innerInvocation) return undefined
  return invocationEffects(innerArgs.join(" "), innerInvocation, wslDir, reading)
}

/** `xargs` runs a command on words nobody sees here: known write commands stay `"write"`, others delegate. */
function xargsEffects(command: string, args: string[], dir: string | undefined, reading: Reading): CheckoutEffect[] {
  let i = 0
  while (i < args.length && args[i].startsWith("-")) i += /^-[nPILsdEa]$/.test(args[i]) ? 2 : 1
  const inner = args.slice(i)
  if (inner.length === 0) return []
  const invocation = unwrapInvocation(inner)
  if (!invocation) return [uncertainEffect(command, dir)]
  if (COMMANDS_WITH_ALL_PATHS.has(invocation.name) || COMMANDS_WITH_LAST_PATH.has(invocation.name)) {
    return [knownWriteEffect(command, dir)]
  }
  return invocationEffects(inner.join(" "), invocation, dir, reading)
}

function knownWriteEffect(part: string, dir: string | undefined): CheckoutEffect {
  return { part, path: dir, beginning: false, classification: "write", opaque: false }
}

function uncertainEffect(part: string, dir: string | undefined): CheckoutEffect {
  return { part, path: dir, beginning: false, classification: "uncertain", opaque: true }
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
  if (unknownAt >= 0 && (known === "" || expanded.slice(unknownAt).includes(".."))) return [uncertainEffect(part, dir)]
  if (!isAbsolute(known) && dir === undefined) return [uncertainEffect(part, dir)]
  return [{ part, path: resolveNormalizedPath(dir ?? "/", known), beginning: unknownAt >= 0, classification: "write", opaque: false }]
}
