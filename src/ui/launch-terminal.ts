import { accessSync, chmodSync, constants, mkdtempSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import {
  buildTerminalLaunchArgs,
  INTERACTIVE_EXEC_SCRIPT,
  NODE_EXEC_KEEP_OPEN_SCRIPT,
} from "./launch-args.js"
import type { UiLaunchConfig } from "./launch-cwd.js"

const LINUX_TERMINAL_CANDIDATES = [
  "ghostty",
  "wezterm",
  "kitty",
  "alacritty",
  "gnome-terminal",
  "x-terminal-emulator",
] as const

const DARWIN_TERMINAL_CANDIDATES = [
  "ghostty",
  "wezterm",
  "kitty",
  "alacritty",
] as const

const WIN32_TERMINAL_CANDIDATES = [
  "wt",
  "wezterm",
  "alacritty",
] as const

const WIN32_DEFAULT_PATHEXT = [".exe", ".cmd", ".bat", ".com"] as const

const DARWIN_EXTRA_DIRS = [
  "/Applications/Ghostty.app/Contents/MacOS",
  "/Applications/WezTerm.app/Contents/MacOS",
  "/Applications/kitty.app/Contents/MacOS",
  "/Applications/Alacritty.app/Contents/MacOS",
  "/opt/homebrew/bin",
] as const

export interface ResolvedTerminal {
  readonly name: string
  readonly binary: string
}

export interface PreparedTerminalLaunch {
  readonly binary: string
  readonly args: readonly string[]
}

export type BinaryResolver = (command: string, env: NodeJS.ProcessEnv) => string | undefined

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK)
    return !statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function normalizeTerminalName(rawCommand: string): string {
  const leaf = rawCommand.split(/[\\/]/).pop() ?? rawCommand
  return leaf.replace(/\.(?:exe|cmd|bat)$/i, "")
}

function win32Extensions(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.PATHEXT?.trim()
  if (!raw) return WIN32_DEFAULT_PATHEXT
  const parsed = raw
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith("."))
  return parsed.length > 0 ? parsed : WIN32_DEFAULT_PATHEXT
}

function candidateFilenames(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  allowExtensionlessOnWin32: boolean,
): readonly string[] {
  if (platform !== "win32") return [command]
  const lower = command.toLowerCase()
  const exts = win32Extensions(env)
  if (exts.some((ext) => lower.endsWith(ext))) return [command]
  const withExts = exts.map((ext) => `${command}${ext}`)
  return allowExtensionlessOnWin32 ? [...withExts, command] : withExts
}

/** Locate an executable on PATH or standard user bin directories across Linux, macOS, and Windows. */
export function findExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const hasPathSep = trimmed.includes("/") || (platform === "win32" && trimmed.includes("\\"))
  if (isAbsolute(trimmed) || hasPathSep) {
    for (const candidate of candidateFilenames(trimmed, env, platform, true)) {
      if (isExecutableFile(candidate, platform)) return candidate
    }
    return undefined
  }

  const pathDelimiter = platform === "win32" ? ";" : ":"
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const pathDirs = (env.PATH ?? env.Path ?? "").split(pathDelimiter).filter(Boolean)
  const extraDirs: string[] =
    platform === "win32"
      ? [
          join(home, ".local", "bin"),
          join(home, ".opencode", "bin"),
        ]
      : [
          join(home, ".local", "bin"),
          join(home, ".opencode", "bin"),
          join(home, ".npm-global", "bin"),
          ...(platform === "darwin" ? [...DARWIN_EXTRA_DIRS] : []),
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
        ]

  const seen = new Set<string>()
  const names = candidateFilenames(trimmed, env, platform, false)
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutableFile(candidate, platform)) return candidate
    }
  }
  return undefined
}

/** Resolve the preferred or auto-detected terminal emulator for the active platform. */
export function resolveTerminal(
  config: UiLaunchConfig,
  env: NodeJS.ProcessEnv,
  resolveBinary: BinaryResolver,
  platform: NodeJS.Platform = process.platform,
): ResolvedTerminal | undefined {
  const preferred = env.RATTORNEY_UI_TERMINAL?.trim() || config.terminal?.trim()
  if (preferred) {
    if (preferred === "terminal-app" || preferred === "Terminal" || preferred === "Terminal.app") {
      const openBin = resolveBinary("open", env)
      return openBin ? { name: "terminal-app", binary: openBin } : undefined
    }
    const bin = resolveBinary(preferred, env)
    if (bin) {
      return { name: normalizeTerminalName(preferred), binary: bin }
    }
    return undefined
  }

  const candidates =
    platform === "darwin"
      ? DARWIN_TERMINAL_CANDIDATES
      : platform === "win32"
        ? WIN32_TERMINAL_CANDIDATES
        : LINUX_TERMINAL_CANDIDATES

  for (const name of candidates) {
    const bin = resolveBinary(name, env)
    if (bin) return { name, binary: bin }
  }

  if (platform === "darwin") {
    const openBin = resolveBinary("open", env)
    if (openBin) return { name: "terminal-app", binary: openBin }
  }

  return undefined
}

/** Human-readable refusal message when no supported terminal emulator is available on this platform. */
export function terminalNotFoundDetail(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    return "No supported terminal emulator (ghostty, wezterm, kitty, alacritty, or macOS Terminal.app via open) was found."
  }
  if (platform === "win32") {
    return "No supported terminal emulator (wt, wezterm, alacritty) was found."
  }
  return "No supported terminal emulator (ghostty, wezterm, kitty, alacritty, gnome-terminal) was found."
}

/** Strictly single-quote an argument for POSIX `sh` (zero expansion; refuses NUL bytes). */
export function quotePosixArg(value: string): string {
  if (value.includes("\0")) {
    throw new Error("REFUSED: terminal launch argument contains a NUL byte.")
  }
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** Build the self-cleaning POSIX `.command` script opened by macOS `Terminal.app` via `open -a Terminal`. */
export function buildMacTerminalCommandScript(
  cwd: string,
  ideBinary: string,
  ideArgs: readonly string[],
): string {
  const argvLine = [ideBinary, ...ideArgs].map(quotePosixArg).join(" ")
  const safeCwd = quotePosixArg(cwd)
  const safeBin = quotePosixArg(ideBinary)
  return [
    "#!/bin/sh",
    'rm -f -- "$0"',
    `cd ${safeCwd} || exit 1`,
    argvLine,
    "status=$?",
    `printf '\\n[rattorney] %s exited with status %s. Press Enter to close.\\n' ${safeBin} "$status"`,
    "read -r _",
    "",
  ].join("\n")
}

/**
 * Prepare final binary + argv for launching an IDE inside the resolved terminal emulator.
 * Guarantees keep-open behaviour on Linux, macOS (including built-in Terminal.app), and Windows.
 */
export function prepareTerminalLaunch(options: {
  readonly terminal: ResolvedTerminal
  readonly cwd: string
  readonly ideBinary: string
  readonly ideArgs: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly resolveBinary: BinaryResolver
  readonly platform?: NodeJS.Platform
  readonly nodeBinary?: string
  readonly tempBaseDir?: string
}): PreparedTerminalLaunch {
  const platform = options.platform ?? process.platform
  if (options.terminal.name === "terminal-app") {
    const dir = mkdtempSync(join(options.tempBaseDir ?? tmpdir(), "rattorney-term-"))
    const scriptPath = join(dir, "launch.command")
    const content = buildMacTerminalCommandScript(options.cwd, options.ideBinary, options.ideArgs)
    writeFileSync(scriptPath, content, { mode: 0o700 })
    chmodSync(scriptPath, 0o700)
    return {
      binary: options.terminal.binary,
      args: ["-a", "Terminal", scriptPath],
    }
  }

  const bashBinary = platform === "win32" ? undefined : options.resolveBinary("bash", options.env)
  const nodeWrapperBinary = platform === "win32" ? (options.nodeBinary ?? process.execPath) : undefined
  const args = buildTerminalLaunchArgs(
    options.terminal.name,
    options.cwd,
    options.ideBinary,
    options.ideArgs,
    bashBinary,
    nodeWrapperBinary,
  )
  return { binary: options.terminal.binary, args }
}

export { INTERACTIVE_EXEC_SCRIPT, NODE_EXEC_KEEP_OPEN_SCRIPT }
