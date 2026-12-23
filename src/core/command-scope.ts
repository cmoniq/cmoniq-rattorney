/**
 * The directory a command stands in.
 *
 * A command that changes the directory writes into the directory it changed to: `cd sub && rm file`
 * removes `sub/file`, not the `file` of the root. The record of a session names the files that
 * were written, so the directory of each part of a command has to be known before a path can be
 * placed. A directory the command does not say stays unknown, and a path in it stays relative
 * rather than being placed against a directory that may be the wrong one.
 */

import { isAbsolute } from "node:path"
import { normalizeWindowsPath, resolveNormalizedPath } from "./normalize-windows-path.js"

/** One part of a command, with the directory it runs in. */
export interface ShellPart {
  /** The text of the part, without the brackets that group it. */
  text: string
  /** The directory the part runs in; undefined when the command does not say. */
  dir: string | undefined
}

/** The directory a command names for itself. */
type OwnDirectory =
  | { kind: "none" }
  | { kind: "known"; dir: string }
  | { kind: "unknown" }

/** The command a part runs, its arguments, and the directory it names for itself. */
export interface CommandScope {
  /** The name of the command, without its path. */
  name: string
  /** The arguments of the command, without the name. */
  args: string[]
  /** The directory the command names for itself. */
  own: OwnDirectory
}

/** The commands that run another command instead of doing a thing of their own. */
const PREFIX_COMMANDS = new Set(["env", "command", "nohup", "sudo", "time", "exec"])

/** The commands that change the directory of the shell they run in (matched case-insensitively). */
const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "chdir", "set-location"])

/** PowerShell flags accepted by `Set-Location` before its directory argument. */
const SET_LOCATION_PATH_FLAGS = new Set(["-path", "-literalpath"])

/** The flags with which a command names the directory it works in. */
const OWN_DIRECTORY_FLAGS: Record<string, string[]> = {
  make: ["-C", "--directory"],
  git: ["-C"],
  npm: ["--prefix"],
}

/** The flags of `env` that carry a value; the other flags stand alone. */
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-S", "--split-string"])

/** An assignment at the head of a command, such as `LANG=C`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/**
 * The parts of a shell command, split at the separators of the shell.
 *
 * The quotes are kept, so a separator inside them does not split the command.
 */
function splitShellParts(command: string): string[] {
  const parts: string[] = []
  let current = ""
  let quote = ""
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      current += ch
      // In double quotes a backslash keeps the next quote from closing them.
      if (ch === "\\" && quote === '"' && i + 1 < command.length) current += command[++i]
      else if (ch === quote) quote = ""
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
    if (ch === "&" && (command[i + 1] === ">" || command[i - 1] === ">" || command[i - 1] === "<")) {
      current += ch
      continue
    }
    if (ch === "&" || ch === "|") {
      if (command[i + 1] === ch) i++
      parts.push(current)
      current = ""
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** The words of a shell command, without the quotes that held them together. */
export function shellWords(command: string): string[] {
  const words: string[] = []
  let current = ""
  let quote = ""
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && /["\\$`]/.test(command[i + 1] ?? "")) current += command[++i]
      else if (ch === quote) quote = ""
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        words.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (current) words.push(current)
  return words
}

/** The name of a command, without the path that leads to it. */
function nameOf(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1)
}

/**
 * The command a part of a shell runs, with the directory it names for itself.
 *
 * The prefixes (`sudo`, `env`, ...) stand in front of the command that does the work, and their
 * flags belong to them: `env -C dir rm file` runs `rm` in `dir`, and the file is `dir/file`.
 */
export function commandScope(words: string[]): CommandScope {
  let i = 0
  while (i < words.length && ASSIGNMENT.test(words[i])) i++
  let own: OwnDirectory = { kind: "none" }
  let name = ""
  let args: string[] = []
  while (i < words.length) {
    const word = words[i]
    const base = nameOf(word)
    if (!PREFIX_COMMANDS.has(base)) {
      name = base
      args = words.slice(i + 1)
      break
    }
    i++
    if (base !== "env") {
      // The other prefixes stand alone here: their flags are not read for a directory.
      while (i < words.length && words[i].startsWith("-")) i++
      continue
    }
    while (i < words.length && words[i].startsWith("-")) {
      const flag = words[i]
      if (flag === "-C" || flag === "--chdir") {
        const value = words[i + 1]
        own = value ? { kind: "known", dir: value } : { kind: "unknown" }
        i += 2
        continue
      }
      if (flag.startsWith("--chdir=")) {
        own = { kind: "known", dir: flag.slice("--chdir=".length) }
        i += 1
        continue
      }
      i += ENV_VALUE_FLAGS.has(flag) ? 2 : 1
    }
  }
  if (own.kind === "none") {
    const flags = OWN_DIRECTORY_FLAGS[name]
    if (flags) own = directoryFlag(args, flags)
  }
  return { name, args, own }
}

/** The directory that the flags of a command name, if they name one. */
function directoryFlag(args: string[], flags: string[]): OwnDirectory {
  for (let i = 0; i < args.length; i++) {
    for (const flag of flags) {
      if (args[i] === flag) {
        const value = args[i + 1]
        return value ? { kind: "known", dir: value } : { kind: "unknown" }
      }
      if (args[i].startsWith(`${flag}=`)) {
        return { kind: "known", dir: args[i].slice(flag.length + 1) }
      }
    }
  }
  return { kind: "none" }
}

/** Extract the target directory operand of a directory-change command (`cd`, `pushd`, `Set-Location`). */
function directoryTarget(nameLower: string, args: string[]): string | undefined {
  if (args.length === 0) return undefined
  if (nameLower === "set-location") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      const lower = arg.toLowerCase()
      if (SET_LOCATION_PATH_FLAGS.has(lower)) return args[i + 1]
      if (!arg.startsWith("-")) return arg
    }
    return undefined
  }
  return args[0]
}

/**
 * The directory a change of directory names.
 *
 * A directory the shell computes (`$DIR`, `~`, `cd -`) is not known here: it stays undefined,
 * and the paths that follow it are not placed.
 */
function knownDirectory(base: string | undefined, argument: string | undefined): string | undefined {
  if (base === undefined || argument === undefined) return undefined
  if (argument === "-" || argument === "~") return undefined
  const normalized = normalizeWindowsPath(argument)
  if (/[$`]/.test(normalized)) return undefined
  return resolveNormalizedPath(base, normalized)
}

/**
 * The parts of a command, each with the directory it runs in.
 *
 * A group `( ... )` has the directory it was opened with; a change of directory inside it is
 * the change of the group, and the shell outside keeps the directory it had.
 *
 * @param prepare Changes the text of a part before its directory is read, in the order of the parts.
 */
export function partsWithDirectory(command: string, cwd?: string, prepare?: (text: string) => string): ShellPart[] {
  const parts: ShellPart[] = []
  let dir = cwd
  const groups: Array<string | undefined> = []
  const pushed: Array<string | undefined> = []
  for (const raw of splitShellParts(command)) {
    let text = raw
    const opensGroup = text.startsWith("(")
    const closesGroup = text.endsWith(")")
    if (opensGroup) text = text.slice(1)
    if (closesGroup) text = text.slice(0, -1)
    if (prepare) text = prepare(text.trim())
    const scope = commandScope(shellWords(text))
    const base = dir
    if (opensGroup) groups.push(base)
    const partDir =
      scope.own.kind === "known"
        ? base === undefined
          ? undefined
          : resolveNormalizedPath(base, scope.own.dir)
        : scope.own.kind === "unknown"
          ? undefined
          : base
    parts.push({ text, dir: partDir })
    const nameLower = scope.name.toLowerCase()
    if (DIRECTORY_COMMANDS.has(nameLower)) {
      const target = directoryTarget(nameLower, scope.args)
      if (nameLower === "pushd") {
        pushed.push(dir)
        if (target !== undefined) dir = knownDirectory(base, target)
      } else {
        dir = knownDirectory(base, target)
      }
    } else if (nameLower === "popd") {
      dir = pushed.length > 0 ? (pushed.pop() as string | undefined) : dir
    }
    if (closesGroup) dir = groups.length > 0 ? (groups.pop() as string | undefined) : dir
  }
  return parts
}

/**
 * A path placed in the directory a command runs in.
 *
 * A path that is already absolute keeps its own form, and a path in a directory the command does
 * not say stays relative: the record then holds the name the command used.
 */
export function resolveInDirectory(dir: string | undefined, path: string): string {
  const normalizedPath = normalizeWindowsPath(path)
  if (dir === undefined || isAbsolute(normalizedPath)) return normalizedPath
  return resolveNormalizedPath(dir, normalizedPath)
}
