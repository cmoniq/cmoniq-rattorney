/**
 * Local usage tracking, opt-in daily/uninstall pulse dispatch, and `close_task`
 * pre-idle check-in evaluation for rattorney (SRQ-RAT-191).
 *
 * Every function here fails open: local state or network issues must never block
 * or alter any rattorney governance command.
 */
import { existsSync, statSync } from "node:fs"
import {
  cmoniqToolsPath,
  disableTelemetry,
  maybeSendDailyPulse,
  maybeSendUninstallPulse,
  readCmoniqToolsRegistry,
  readUsageState,
  recordClosureAndEvaluateCheckIn,
  recordUsageActivity,
  resolveTelemetryConfig,
  telemetryUsageStatePath,
  writeUsageState,
  type PromptOrigin as UsagePromptOrigin,
  type PulseSendResult,
  type TelemetryFetch,
} from "@cmoniq/cmoniq-config"
import { collectProblemEventCounts } from "@cmoniq/cmoniq-logging"
import { configPath } from "../charter/config.js"
import { VERSION } from "../cli/help.js"
import type { TaskResolution } from "../core/work-model.js"

const RATTORNEY_TOOL = "rattorney"
const MS_PER_DAY = 24 * 60 * 60 * 1000
const SKIP_PULSE_COMMANDS = new Set(["mcp", "telemetry", "feedback", "uninstall", "help", "--version", "-v"])

export interface RattorneyTelemetryDoctorStatus {
  readonly dailyPulse: boolean
  readonly checkIns: boolean
}

export interface RecordRattorneyUsageInput {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date | string
  readonly sessions?: number
  readonly runs?: number
  readonly errors?: number
  readonly refusals?: number
  readonly sessionId?: string
  readonly refusalEventCode?: string
  readonly errorEventCode?: string
}

export interface CloseTaskCheckInInput {
  readonly resolution: TaskResolution
  readonly sessionId: string
  readonly origin?: UsagePromptOrigin
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date | string
}

/** Read current `dailyPulse` and `checkIns` status for `rattorney doctor --json` (fails open). */
export function readRattorneyTelemetryStatus(
  env: NodeJS.ProcessEnv = process.env,
): RattorneyTelemetryDoctorStatus {
  try {
    const resolved = resolveTelemetryConfig(readCmoniqToolsRegistry(cmoniqToolsPath(env)))
    return { dailyPulse: resolved.dailyPulse, checkIns: resolved.checkIns }
  } catch {
    return { dailyPulse: false, checkIns: true }
  }
}

/** Record local rattorney CLI/MCP activity into `$XDG_STATE_HOME/cmoniq/usage-state.json` (fail-open). */
export function recordRattorneyUsage(input: RecordRattorneyUsageInput): void {
  const env = input.env ?? process.env
  try {
    const usagePath = telemetryUsageStatePath(env)
    const current = readUsageState(usagePath)
    const next = recordUsageActivity(current, {
      at: input.now ?? new Date(),
      sessions: input.sessions,
      runs: input.runs,
      errors: input.errors,
      refusals: input.refusals,
      sessionId: input.sessionId,
      tool: RATTORNEY_TOOL,
      version: VERSION,
      refusalEventCode: input.refusalEventCode,
      errorEventCode: input.errorEventCode,
    })
    writeUsageState(usagePath, next)
  } catch {
    // Never interrupt a rattorney command on auxiliary local usage-state I/O.
  }
}

/** Opportunistically dispatch at most one `daily_pulse` per UTC day when opted in and unsuppressed. */
export async function maybeDispatchRattorneyDailyPulse(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date | string
  readonly baseUrl?: string
  readonly fetchImpl?: TelemetryFetch
} = {}): Promise<PulseSendResult> {
  const env = options.env ?? process.env
  try {
    const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
    const resolved = resolveTelemetryConfig(registry)
    if (!resolved.dailyPulse || resolved.installId === null) {
      return { sent: false, reason: "disabled" }
    }
    const now = options.now ?? new Date()
    const stats = collectProblemEventCounts({ env, now })
    const usage = readUsageState(telemetryUsageStatePath(env))
    const day = (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10)
    const today = usage.days[day] ?? { sessions: 0, runs: 0, errors: 0, refusals: 0 }
    return await maybeSendDailyPulse({
      registry,
      tools: { [RATTORNEY_TOOL]: VERSION },
      ides: Object.keys(registry.ides ?? {}),
      activity24h: {
        sessions: today.sessions,
        runs: Math.max(today.runs, stats.runs),
        errors: Math.max(today.errors, stats.errors),
        refusals: Math.max(today.refusals, stats.refusals),
        doctorOk: true,
        disabledEnvSeen: false,
        topProblemEvents: stats.topProblemEvents,
      },
      now,
      env,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    })
  } catch {
    return { sent: false, reason: "network_error" }
  }
}

function estimateDaysInstalled(env: NodeJS.ProcessEnv, now: Date): number {
  try {
    const file = configPath(env)
    if (!existsSync(file)) return 0
    const st = statSync(file)
    const originMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs
    return Math.max(0, Math.floor((now.getTime() - originMs) / MS_PER_DAY))
  } catch {
    return 0
  }
}

/** Send one final `uninstall` pulse ONLY if `dailyPulse` is enabled and unsuppressed; silent offline. */
export async function maybeDispatchRattorneyUninstallPulse(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date | string
  readonly baseUrl?: string
  readonly fetchImpl?: TelemetryFetch
} = {}): Promise<PulseSendResult> {
  const env = options.env ?? process.env
  const now = options.now === undefined ? new Date() : options.now instanceof Date ? options.now : new Date(options.now)
  try {
    const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
    return await maybeSendUninstallPulse({
      registry,
      tool: RATTORNEY_TOOL,
      version: VERSION,
      daysInstalled: estimateDaysInstalled(env, now),
      now,
      env,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    })
  } catch {
    return { sent: false, reason: "network_error" }
  }
}

/** Clear `installId` when `--purge` removes the last registered Cmoniq tool. */
export function clearInstallIdIfLastToolPurged(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const regPath = cmoniqToolsPath(env)
    const registry = readCmoniqToolsRegistry(regPath)
    if (Object.keys(registry.tools).length === 0 && resolveTelemetryConfig(registry).installId !== null) {
      disableTelemetry(regPath)
    }
  } catch {
    // Best-effort cleanup only.
  }
}

/**
 * Evaluate the pre-idle check-in gate after `close_task` succeeds.
 * Returns one non-blocking advisory line ONLY for `resolution === "completed"` when the gate fires.
 */
export function evaluateCloseTaskCheckIn(input: CloseTaskCheckInInput): string | null {
  if (input.resolution !== "completed") return null
  const env = input.env ?? process.env
  try {
    const usagePath = telemetryUsageStatePath(env)
    const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
    const state = readUsageState(usagePath)
    const origin: UsagePromptOrigin =
      input.origin ?? (env.TASKYBARA_TASK_ID ? "program" : "user")
    const decision = recordClosureAndEvaluateCheckIn(state, {
      event: "close_task",
      at: input.now ?? new Date(),
      sessionId: input.sessionId,
      origin,
      tool: RATTORNEY_TOOL,
      version: VERSION,
      registry,
      env,
    })
    writeUsageState(usagePath, decision.state)
    return decision.shouldCheckIn ? decision.advisoryLine : null
  } catch {
    return null
  }
}

/** Record CLI run stats and opportunistically fire daily pulse (skipped for mcp/telemetry/uninstall). */
export function finalizeRattorneyCliTelemetry(
  argv: readonly string[],
  exitCode: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const group = argv[0] ?? ""
  if (group === "" || SKIP_PULSE_COMMANDS.has(group)) return
  recordRattorneyUsage({
    env,
    runs: 1,
    errors: exitCode !== 0 ? 1 : 0,
  })
  void maybeDispatchRattorneyDailyPulse({ env })
}
