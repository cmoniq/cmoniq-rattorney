/** The programs that mostly read, and the options with which they write a file after all. */

import { classifyShellCommand, SUBSTITUTION_WORD, type HeredocBody, type ShellCommandClass } from "@cmoniq/cmoniq-ide-adapter"
import { pythonOnlyReads } from "./python-reads.js"

/** The output of `curl -O`: a file in the directory of the command, named by the address. */
export const REMOTE_NAME = Symbol("the name of the remote file")

const CURL_OUTPUT_FLAGS = new Set([
  "--output", "--output-dir", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--etag-save",
  "--stderr", "--hsts", "--alt-svc", "--libcurl",
])
const CURL_OUTPUT_LETTERS = "oDc"
const CURL_VALUE_LETTERS = "mHAXdubewrxTFEUCYyzPQt"

/** The files a curl writes; undefined when a configuration file decides it. */
export function curlOutputs(args: readonly string[]): (string | typeof REMOTE_NAME)[] | undefined {
  const outputs: (string | typeof REMOTE_NAME)[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--config" || arg.startsWith("--config=")) return undefined
    if (arg.startsWith("--remote-name")) outputs.push(REMOTE_NAME)
    if (CURL_OUTPUT_FLAGS.has(arg)) outputs.push(args[++i] ?? REMOTE_NAME)
    if (arg.startsWith("--") || !arg.startsWith("-")) continue
    for (let at = 1; at < arg.length; at++) {
      const letter = arg[at]
      if (letter === "K") return undefined
      if (letter === "O") outputs.push(REMOTE_NAME)
      const writes = CURL_OUTPUT_LETTERS.includes(letter)
      if (!writes && !CURL_VALUE_LETTERS.includes(letter)) continue
      // The value of a flag is the rest of its word, or else the next word.
      const value = arg.slice(at + 1) || args[++i]
      if (writes) outputs.push(value ?? REMOTE_NAME)
      break
    }
  }
  return outputs
}

const READING_JS_PKG_VERBS = new Set([
  "ls", "list", "view", "info", "show", "outdated", "root", "prefix", "search", "whoami", "ping",
  "why", "explain", "licenses",
])
const JS_PKG_VALUE_FLAGS = new Set(["--prefix", "-C", "--dir", "--workspace", "-w"])

/** Whether an `npm` / `pnpm` / `yarn` command only queries package metadata without mutating files. */
export function isReadingJsPackageQuery(name: string, args: readonly string[]): boolean {
  if (name !== "npm" && name !== "pnpm" && name !== "yarn") return false
  const verbs: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (JS_PKG_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith("-")) continue
    verbs.push(arg)
    if (verbs.length >= 2) break
  }
  return READING_JS_PKG_VERBS.has(verbs[0] ?? "") || (verbs[0] === "config" && ["get", "list", "ls"].includes(verbs[1] ?? ""))
}

/** Whether an npm command only asks. */
export function isReadingNpm(args: readonly string[]): boolean {
  return isReadingJsPackageQuery("npm", args)
}

const VERSION_PROBE_COMMANDS = new Set(["node", "nodejs", "python", "python3", "bash", "sh", "npm", "pnpm", "yarn"])
const SOLO_VERSION_OR_HELP_FLAGS = new Set(["--version", "-v", "-V", "--help", "-h"])

/** Whether a command is strictly a single-flag version/help probe that never writes checkout files. */
export function isVersionOrHelpProbe(name: string, args: readonly string[]): boolean {
  return VERSION_PROBE_COMMANDS.has(name) && args.length === 1 && SOLO_VERSION_OR_HELP_FLAGS.has(args[0])
}

const SSH_SAFE_BOOL_FLAGS = new Set(["n", "T", "t", "q", "v", "4", "6", "C", "x"])
const SSH_SAFE_VALUE_FLAGS = new Set(["p", "l", "i", "J"])
const SSH_SAFE_OPTIONS = new Set([
  "batchmode", "connecttimeout", "stricthostkeychecking", "loglevel", "serveraliveinterval",
  "serveralivecountmax", "identitiesonly", "preferredauthentications", "connectionattempts",
  "addressfamily", "compression",
])

function isSafeSshOption(raw: string | undefined): boolean {
  if (!raw) return false
  const sep = raw.search(/[=\s]/)
  if (sep <= 0) return false
  const key = raw.slice(0, sep).trim().toLowerCase()
  const value = raw.slice(sep + 1).trim()
  if (key === "userknownhostsfile") return value === "/dev/null"
  return SSH_SAFE_OPTIONS.has(key)
}

/**
 * Classify an `ssh` invocation for checkout safety:
 * - `"read"` when only safe connection flags are used and the remote command is strictly `"read"`.
 * - `"write"` when a local file-writing flag (`-E`) is used or the remote command is `"write"`.
 * - `"uncertain"` for interactive ssh, tunneling/proxy/config flags, or opaque remote commands.
 */
export function classifySshForCheckout(args: readonly string[]): ShellCommandClass {
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === "--") {
      i += 1
      break
    }
    if (!arg.startsWith("-") || arg === "-") break
    if (arg.startsWith("--")) return "uncertain"
    const chars = arg.slice(1)
    if (chars.length === 0) return "uncertain"
    for (let c = 0; c < chars.length; c += 1) {
      const ch = chars[c]
      if (ch === "E") return "write"
      if (ch === "o") {
        const option = chars.slice(c + 1) || args[++i]
        if (!isSafeSshOption(option)) return "uncertain"
        break
      }
      if (SSH_SAFE_VALUE_FLAGS.has(ch)) {
        if (c === chars.length - 1) i += 1
        break
      }
      if (!SSH_SAFE_BOOL_FLAGS.has(ch)) return "uncertain"
    }
    i += 1
  }
  // Destination host followed by at least one remote command token.
  if (i + 1 >= args.length) return "uncertain"
  const remoteCommand = args.slice(i + 1).join(" ").trim()
  if (!remoteCommand) return "uncertain"
  return classifyShellCommand(remoteCommand)
}

const BIOME_READ_SUBCOMMANDS = new Set(["check", "lint", "format"])
const BIOME_WRITE_FLAGS = new Set(["--write", "--apply", "--apply-unsafe", "--unsafe", "--fix"])
const OXLINT_WRITE_FLAGS = new Set(["--fix", "--fix-suggestions", "--fix-dangerously", "-o", "--output"])
const ESLINT_WRITE_FLAGS = new Set(["--fix", "--fix-type", "--cache", "-o", "--output-file"])

/** Whether a linter command (direct or via `npx [--no-install]`) strictly checks/prints without modifying files. */
export function isReadingLinter(name: string, args: readonly string[]): boolean {
  let tool = name
  let toolArgs = args
  if (name === "npx") {
    let idx = 0
    while (idx < args.length && args[idx].startsWith("-")) {
      const flag = args[idx]
      if (flag !== "--no-install" && flag !== "--no") return false
      idx += 1
    }
    if (idx >= args.length) return false
    tool = args[idx]
    toolArgs = args.slice(idx + 1)
  }
  if (tool === "oxlint") {
    return !toolArgs.some((a) => OXLINT_WRITE_FLAGS.has(a) || a.startsWith("--output=") || a.startsWith("--fix"))
  }
  if (tool === "biome") {
    const sub = toolArgs.find((a) => !a.startsWith("-"))
    if (!sub || !BIOME_READ_SUBCOMMANDS.has(sub)) return false
    return !toolArgs.some((a) => BIOME_WRITE_FLAGS.has(a) || a.startsWith("--write=") || a.startsWith("--apply"))
  }
  if (tool === "eslint") {
    return !toolArgs.some(
      (a) =>
        ESLINT_WRITE_FLAGS.has(a) ||
        a.startsWith("--fix") ||
        a.startsWith("--output-file=") ||
        a.startsWith("--cache"),
    )
  }
  return false
}

/** The flags of python that change how it starts, not what it runs. */
const PYTHON_START_FLAG = /^-[IsSEuBq]+$/
const INLINE_CODE = /\s-[IsSEuBq]*c\s+(?:'([^']*)'|"([^"]*)")(?=\s|$)/

/** Whether a python command runs code that the check can see and that only reads. */
export function isReadingPython(command: string, args: readonly string[], heredoc?: HeredocBody): boolean {
  const start = args.findIndex((arg) => !PYTHON_START_FLAG.test(arg))
  const first = start < 0 ? undefined : args[start]
  if (first === "-m") return args[start + 1] === "json.tool" && args.slice(start + 2).filter((arg) => !arg.startsWith("-")).length < 2
  if (first === undefined || first === "-") {
    return heredoc !== undefined && (heredoc.quoted || !/[$`\\]/.test(heredoc.text)) && pythonOnlyReads(heredoc.text)
  }
  if (!/^-[IsSEuBq]*c$/.test(first)) return false
  const code = INLINE_CODE.exec(command)
  if (!code) return false
  // In double quotes the shell changes the code before python sees it.
  if (code[2] !== undefined && (/[$`]|\\["\\\n]/.test(code[2]) || code[2].includes(SUBSTITUTION_WORD))) return false
  return pythonOnlyReads(code[1] ?? code[2] ?? "")
}
