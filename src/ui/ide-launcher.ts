import { spawn } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import { readUiLaunchConfig, resolveTaskWorkingDir, type UiLaunchConfig, type WorkingDirSource } from "./launch-cwd.js"

/** Canonical identifiers for supported interactive agentic IDEs. */
export const SUPPORTED_LAUNCH_IDE_IDS = ["opencode", "claude-code", "antigravity", "codex"] as const
export type LaunchIdeId = (typeof SUPPORTED_LAUNCH_IDE_IDS)[number]

export interface LaunchIdeInfo {
  readonly id: LaunchIdeId
  readonly label: string
  readonly shortLabel: string
  readonly available: boolean
}

export interface LauncherInfo {
  readonly enabled: boolean
  readonly terminal?: string
  readonly ides: readonly LaunchIdeInfo[]
}

export interface SpawnSpec {
  readonly binary: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

export type SpawnLauncherProcess = (spec: SpawnSpec) => { readonly pid?: number }

export interface IdeLauncherOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly workspaceRoot?: string
  readonly config?: UiLaunchConfig
  readonly spawnProcess?: SpawnLauncherProcess
  readonly resolveBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
}

export type LaunchTaskResult =
  | {
      readonly ok: true
      readonly ide: LaunchIdeId
      readonly label: string
      readonly taskId: string
      readonly shortId: string
      readonly cwd: string
      readonly cwdSource: WorkingDirSource
      readonly terminal: string
      readonly pid?: number
    }
  | {
      readonly ok: false
      readonly status: number
      readonly error: string
      readonly detail: string
      readonly recovery: string
    }

interface IdeSpec {
  readonly id: LaunchIdeId
  readonly label: string
  readonly shortLabel: string
  readonly defaultCommand: string
  readonly buildArgs: (prompt: string, cwd: string) => readonly string[]
}

const IDE_SPECS: readonly IdeSpec[] = [
  {
    id: "opencode",
    label: "OpenCode",
    shortLabel: "OC",
    defaultCommand: "opencode",
    buildArgs: (prompt, cwd) => ["--prompt", prompt, cwd],
  },
  {
    id: "claude-code",
    label: "Claude Code",
    shortLabel: "Claude",
    defaultCommand: "claude",
    buildArgs: (prompt) => [prompt],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "AGY",
    defaultCommand: "agy",
    buildArgs: (prompt) => ["--prompt-interactive", prompt],
  },
  {
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    defaultCommand: "codex",
    buildArgs: (prompt) => [prompt],
  },
]

const TERMINAL_CANDIDATES = [
  "ghostty",
  "wezterm",
  "kitty",
  "alacritty",
  "gnome-terminal",
  "x-terminal-emulator",
] as const

/**
 * Constant static bash wrapper: executes positional argv (`"$@"`) inside an interactive shell
 * so user PATH/env (`~/.bashrc`) are available while keeping task strings 100% outside shell parsing.
 */
const INTERACTIVE_EXEC_SCRIPT =
  '"$@"; status=$?; if [ "$status" -ne 0 ]; then printf \'\\n[rattorney] %s exited with status %s. Press Enter to close.\\n\' "$1" "$status"; read -r _; fi'

export function isLaunchIdeId(value: unknown): value is LaunchIdeId {
  return typeof value === "string" && (SUPPORTED_LAUNCH_IDE_IDS as readonly string[]).includes(value)
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK)
    return !statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

/** Locate an executable on PATH or standard user bin directories (portable, no personal paths). */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  if (isAbsolute(trimmed) || trimmed.includes("/")) {
    return isExecutableFile(trimmed) ? trimmed : undefined
  }

  const home = env.HOME?.trim() || homedir()
  const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean)
  const extraDirs = [
    join(home, ".local", "bin"),
    join(home, ".opencode", "bin"),
    join(home, ".npm-global", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]
  const seen = new Set<string>()
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, trimmed)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

function resolveTerminal(
  config: UiLaunchConfig,
  env: NodeJS.ProcessEnv,
  resolveBinary: (command: string, env: NodeJS.ProcessEnv) => string | undefined,
): { readonly name: string; readonly binary: string } | undefined {
  const preferred = env.RATTORNEY_UI_TERMINAL?.trim() || config.terminal?.trim()
  if (preferred) {
    const bin = resolveBinary(preferred, env)
    if (bin) {
      const name = preferred.split("/").pop() || preferred
      return { name, binary: bin }
    }
    return undefined
  }
  for (const name of TERMINAL_CANDIDATES) {
    const bin = resolveBinary(name, env)
    if (bin) return { name, binary: bin }
  }
  return undefined
}

/** Build a clean, single-paragraph initial prompt seeding an agent session for a rattorney task. */
export function buildTaskLaunchPrompt(task: Task): string {
  const shortId = deriveShortTaskId(task.id)
  const cleanTitle = task.title.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
  const chainPart = task.chain ? `, chain: ${task.chain}` : ""
  return (
    `Claim and work on rattorney task ${shortId} (${task.id}): "${cleanTitle}" ` +
    `(project: ${task.project}, status: ${task.status}${chainPart}). ` +
    `Start by inspecting the full task details with rattorney (get_task / rattorney task show ${shortId}), ` +
    `claim it if unclaimed, review its linked requirements and verification checks, and follow the project handbook.`
  )
}

/** Build argv array for launching a terminal emulator running the IDE command without shell interpolation. */
export function buildTerminalLaunchArgs(
  terminalName: string,
  cwd: string,
  ideBinary: string,
  ideArgs: readonly string[],
  bashBinary: string | undefined,
): readonly string[] {
  const inner: readonly string[] = bashBinary
    ? [bashBinary, "-ic", INTERACTIVE_EXEC_SCRIPT, "rattorney-launch", ideBinary, ...ideArgs]
    : [ideBinary, ...ideArgs]

  switch (terminalName) {
    case "ghostty":
      return [`--working-directory=${cwd}`, "-e", ...inner]
    case "wezterm":
      return ["start", "--cwd", cwd, "--", ...inner]
    case "kitty":
      return ["--directory", cwd, ...inner]
    case "alacritty":
      return ["--working-directory", cwd, "-e", ...inner]
    case "gnome-terminal":
      return [`--working-directory=${cwd}`, "--", ...inner]
    default:
      return ["-e", ...inner]
  }
}

function defaultSpawnDetached(spec: SpawnSpec): { readonly pid?: number } {
  const child = spawn(spec.binary, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: "ignore",
    detached: true,
  })
  child.on("error", () => {
    // Detached launcher failure is surfaced if synchronous or ignored once detached.
  })
  child.unref()
  return { pid: child.pid }
}

/** Inspect available terminal emulator and agentic IDE binaries for the browser UI. */
export function inspectLauncher(options: IdeLauncherOptions = {}): LauncherInfo {
  const env = options.env ?? process.env
  const config = options.config ?? readUiLaunchConfig(env)
  if (config.enabled === false) {
    return { enabled: false, ides: [] }
  }
  const resolveBinary = options.resolveBinary ?? findExecutable
  const terminal = resolveTerminal(config, env, resolveBinary)

  const ides: LaunchIdeInfo[] = IDE_SPECS.map((spec) => {
    const command = config.ides?.[spec.id]?.command ?? spec.defaultCommand
    const available = Boolean(resolveBinary(command, env))
    return {
      id: spec.id,
      label: spec.label,
      shortLabel: spec.shortLabel,
      available,
    }
  })

  return {
    enabled: true,
    ...(terminal ? { terminal: terminal.name } : {}),
    ides,
  }
}

/** Spawn a detached interactive terminal session for the requested IDE and rattorney task. */
export function launchTaskInIde(
  task: Task,
  ideId: LaunchIdeId,
  options: IdeLauncherOptions = {},
): LaunchTaskResult {
  const env = options.env ?? process.env
  const config = options.config ?? readUiLaunchConfig(env)
  if (config.enabled === false) {
    return {
      ok: false,
      status: 403,
      error: "launcher_disabled",
      detail: "IDE session launching is disabled in rattorney configuration.",
      recovery: "Remove ui.launch.enabled=false from ~/.config/rattorney/config.json to re-enable it.",
    }
  }

  const spec = IDE_SPECS.find((entry) => entry.id === ideId)
  if (!spec) {
    return {
      ok: false,
      status: 400,
      error: "unknown_ide",
      detail: `Unsupported IDE "${String(ideId)}".`,
      recovery: `Choose one of: ${SUPPORTED_LAUNCH_IDE_IDS.join(", ")}.`,
    }
  }

  const resolveBinary = options.resolveBinary ?? findExecutable
  const terminal = resolveTerminal(config, env, resolveBinary)
  if (!terminal) {
    return {
      ok: false,
      status: 422,
      error: "terminal_not_found",
      detail: "No supported terminal emulator (ghostty, wezterm, kitty, alacritty, gnome-terminal) was found.",
      recovery: "Install a supported terminal emulator or set ui.launch.terminal in ~/.config/rattorney/config.json.",
    }
  }

  const override = config.ides?.[spec.id]
  const ideCommand = override?.command ?? spec.defaultCommand
  const ideBinary = resolveBinary(ideCommand, env)
  if (!ideBinary) {
    return {
      ok: false,
      status: 422,
      error: "ide_not_found",
      detail: `Could not locate executable "${ideCommand}" for ${spec.label}.`,
      recovery: `Ensure "${ideCommand}" is installed on PATH or set ui.launch.ides.${spec.id}.command in config.json.`,
    }
  }

  const resolvedCwd = resolveTaskWorkingDir(task, {
    config,
    workspaceRoot: options.workspaceRoot,
    env,
  })
  if (!resolvedCwd.ok) {
    return {
      ok: false,
      status: 422,
      error: resolvedCwd.error,
      detail: resolvedCwd.detail,
      recovery: resolvedCwd.recovery,
    }
  }

  const prompt = buildTaskLaunchPrompt(task)
  const ideArgs = [...(override?.extra_args ?? []), ...spec.buildArgs(prompt, resolvedCwd.cwd)]
  const bashBinary = process.platform === "win32" ? undefined : resolveBinary("bash", env)
  const terminalArgs = buildTerminalLaunchArgs(terminal.name, resolvedCwd.cwd, ideBinary, ideArgs, bashBinary)

  const spawner = options.spawnProcess ?? defaultSpawnDetached
  try {
    const spawned = spawner({
      binary: terminal.binary,
      args: terminalArgs,
      cwd: resolvedCwd.cwd,
      env,
    })
    return {
      ok: true,
      ide: spec.id,
      label: spec.label,
      taskId: task.id,
      shortId: deriveShortTaskId(task.id),
      cwd: resolvedCwd.cwd,
      cwdSource: resolvedCwd.source,
      terminal: terminal.name,
      ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
    }
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: "launch_failed",
      detail: err instanceof Error ? err.message : String(err),
      recovery: `Verify that "${terminal.name}" can open a window in the current desktop session.`,
    }
  }
}
