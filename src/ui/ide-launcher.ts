import { spawn } from "node:child_process"
import { connectTo } from "@cmoniq/cmoniq-logging"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { Task } from "../core/work-model.js"
import {
  buildTaskLaunchPrompt,
  buildTerminalLaunchArgs,
  collectLaunchTaskWarnings,
  IDE_SPECS,
  isLaunchEffort,
  isLaunchIdeId,
  isLaunchMode,
  SUPPORTED_LAUNCH_EFFORTS,
  SUPPORTED_LAUNCH_IDE_IDS,
  SUPPORTED_LAUNCH_MODES,
  type LaunchEffort,
  type LaunchIdeCapabilities,
  type LaunchIdeId,
  type LaunchMode,
  type LaunchSessionOptions,
} from "./launch-args.js"
import { readUiLaunchConfig, resolveTaskWorkingDir, type UiLaunchConfig, type WorkingDirSource } from "./launch-cwd.js"
import {
  findExecutable,
  prepareTerminalLaunch,
  resolveTerminal,
  terminalNotFoundDetail,
} from "./launch-terminal.js"

export {
  buildTaskLaunchPrompt,
  buildTerminalLaunchArgs,
  collectLaunchTaskWarnings,
  findExecutable,
  IDE_SPECS,
  isLaunchEffort,
  isLaunchIdeId,
  isLaunchMode,
  resolveTerminal,
  SUPPORTED_LAUNCH_EFFORTS,
  SUPPORTED_LAUNCH_IDE_IDS,
  SUPPORTED_LAUNCH_MODES,
  type LaunchEffort,
  type LaunchIdeCapabilities,
  type LaunchIdeId,
  type LaunchMode,
  type LaunchSessionOptions,
}

export interface LaunchIdeInfo {
  readonly id: LaunchIdeId
  readonly label: string
  readonly shortLabel: string
  readonly available: boolean
}

export interface LaunchDispatcherInfo {
  readonly enabled: boolean
  readonly label: string
  readonly sessionPattern?: string
  readonly defaultSummary?: string
}

export interface LauncherInfo {
  readonly enabled: boolean
  readonly terminal?: string
  readonly ides: readonly LaunchIdeInfo[]
  readonly dispatcher?: LaunchDispatcherInfo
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
  readonly cwd?: string
  readonly platform?: NodeJS.Platform
  readonly nodeBinary?: string
  readonly config?: UiLaunchConfig
  readonly spawnProcess?: SpawnLauncherProcess
  readonly resolveBinary?: (command: string, env: NodeJS.ProcessEnv) => string | undefined
  readonly now?: () => number
  readonly allTasksById?: ReadonlyMap<string, Task>
  readonly localHost?: string
}

export type LaunchTaskResult =
  | {
      readonly ok: true
      readonly ide: LaunchIdeId
      readonly label: string
      readonly taskId: string
      readonly shortId: string
      readonly taskIds: readonly string[]
      readonly shortIds: readonly string[]
      readonly model?: string
      readonly effort?: LaunchEffort
      readonly mode?: LaunchMode
      readonly cwd: string
      readonly cwdSource: WorkingDirSource
      readonly terminal: string
      readonly pid?: number
      readonly warnings?: readonly string[]
    }
  | {
      readonly ok: false
      readonly status: number
      readonly error: string
      readonly detail: string
      readonly recovery: string
    }

export function defaultSpawnDetached(spec: SpawnSpec): { readonly pid?: number } {
  connectTo("agents", "cli")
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
  const platform = options.platform ?? process.platform
  const resolveBinary = options.resolveBinary ?? ((cmd, e) => findExecutable(cmd, e, platform))
  const terminal = resolveTerminal(config, env, resolveBinary, platform)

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

  const dispatcher: LaunchDispatcherInfo | undefined = config.dispatcher?.enabled
    ? {
        enabled: true,
        label: config.dispatcher.label,
        ...(config.dispatcher.session_pattern ? { sessionPattern: config.dispatcher.session_pattern } : {}),
        ...(config.dispatcher.default_summary ? { defaultSummary: config.dispatcher.default_summary } : {}),
      }
    : undefined

  return {
    enabled: true,
    ...(terminal ? { terminal: terminal.name } : {}),
    ides,
    ...(dispatcher ? { dispatcher } : {}),
  }
}

/** Spawn a detached interactive terminal session for one or multiple combined rattorney tasks. */
export function launchTasksInIde(
  tasks: readonly Task[],
  ideId: LaunchIdeId,
  sessionOptions: LaunchSessionOptions = {},
  options: IdeLauncherOptions = {},
): LaunchTaskResult {
  if (tasks.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "missing_task_id",
      detail: "At least one task is required to launch a session.",
      recovery: "Select one or more tasks before launching.",
    }
  }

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

  const platform = options.platform ?? process.platform
  const resolveBinary = options.resolveBinary ?? ((cmd, e) => findExecutable(cmd, e, platform))
  const terminal = resolveTerminal(config, env, resolveBinary, platform)
  if (!terminal) {
    return {
      ok: false,
      status: 422,
      error: "terminal_not_found",
      detail: terminalNotFoundDetail(platform),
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

  const primaryTask = tasks[0]!
  const resolvedCwd = resolveTaskWorkingDir(primaryTask, {
    config,
    workspaceRoot: options.workspaceRoot,
    cwd: options.cwd,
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

  const prompt =
    sessionOptions.promptOverride?.trim() ||
    buildTaskLaunchPrompt(tasks, sessionOptions.extraInstructions)
  const ideArgs = [
    ...(override?.extra_args ?? []),
    ...spec.buildArgs(prompt, resolvedCwd.cwd, sessionOptions),
  ]
  const prepared = prepareTerminalLaunch({
    terminal,
    cwd: resolvedCwd.cwd,
    ideBinary,
    ideArgs,
    env,
    resolveBinary,
    platform,
    ...(options.nodeBinary ? { nodeBinary: options.nodeBinary } : {}),
  })

  const spawner = options.spawnProcess ?? defaultSpawnDetached
  try {
    const spawned = spawner({
      binary: prepared.binary,
      args: prepared.args,
      cwd: resolvedCwd.cwd,
      env,
    })
    const taskIds = tasks.map((task) => task.id)
    const shortIds = tasks.map((task) => deriveShortTaskId(task.id))
    const warnings = collectLaunchTaskWarnings(
      tasks,
      (options.now ?? Date.now)(),
      options.allTasksById,
      options.localHost,
    )
    return {
      ok: true,
      ide: spec.id,
      label: spec.label,
      taskId: taskIds[0]!,
      shortId: shortIds[0]!,
      taskIds,
      shortIds,
      ...(sessionOptions.model?.trim() ? { model: sessionOptions.model.trim() } : {}),
      ...(sessionOptions.effort ? { effort: sessionOptions.effort } : {}),
      ...(sessionOptions.mode && sessionOptions.mode !== "default" ? { mode: sessionOptions.mode } : {}),
      cwd: resolvedCwd.cwd,
      cwdSource: resolvedCwd.source,
      terminal: terminal.name,
      ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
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

/** Backward-compatible single-task launch wrapper. */
export function launchTaskInIde(
  task: Task,
  ideId: LaunchIdeId,
  options: IdeLauncherOptions = {},
): LaunchTaskResult {
  return launchTasksInIde([task], ideId, {}, options)
}
