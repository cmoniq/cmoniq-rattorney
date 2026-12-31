/**
 * Best-effort completed-task observation reporting to `quotapus` (SRQ-RAT-233).
 *
 * On `close_task` (`completed`) with a bound session, pushes strictly non-sensitive metadata
 * and optional measured weekly share to `POST /v1/estimates/observations`. Makes zero network
 * calls when `quotapus` is neither configured nor registered, and fails open silently (zero
 * warnings, zero errors) whenever `quotapus` is absent, unreachable, or rejects the payload.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { cmoniqToolsPath, readCmoniqToolEntry, xdgConfigHome } from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"
import { buildQuotapusRequestHeaders } from "./quotapus-limits.js"
import { isTerminalStatus, type Task } from "./work-model.js"

/** Default HTTP timeout for best-effort task observation pushes to quotapus. */
export const OBSERVATION_PUSH_TIMEOUT_MS = 1_500

/** Fallback task class when a task declares neither a `class:<name>` tag nor a chain. */
export const DEFAULT_TASK_CLASS = "general"

const QUOTAPUS_TOOL = "quotapus"
const DEFAULT_LOCAL_QUOTAPUS_PORT = 8791
const QUOTAPUS_REMOTE_ENV_FILENAME = "remote.env"
const IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const SUBSCRIPTION_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/

/** Resolved `quotapus` HTTP target for pushing task cost observations. */
export interface QuotapusObservationTarget {
  readonly baseUrl: string
  readonly apiToken?: string
}

/** Strictly allowlisted, non-sensitive observation payload sent to `POST /v1/estimates/observations`. */
export interface TaskObservationPayload {
  readonly taskClass: string
  readonly project?: string
  readonly sessionId: string
  readonly subscription?: string
  readonly model?: string
  readonly measuredWeeklyShare?: number
  readonly startedAt?: string
  readonly finishedAt?: string
}

/** Injectable reporter seam used by deterministic unit tests. */
export type TaskObservationReporter = (payload: TaskObservationPayload) => Promise<void> | void

/** Derive a normalized, identifier-safe `taskClass` from a task's `class:*` tag or `chain`. */
export function deriveTaskClass(task: Pick<Task, "chain" | "tags">): string {
  for (const rawTag of task.tags ?? []) {
    const trimmed = rawTag.trim()
    if (!trimmed.toLowerCase().startsWith("class:")) continue
    const suffix = trimmed.slice("class:".length).trim().toLowerCase()
    if (IDENTIFIER_RE.test(suffix)) return suffix
  }
  const chain = task.chain?.trim().toLowerCase()
  if (chain && IDENTIFIER_RE.test(chain)) return chain
  return DEFAULT_TASK_CLASS
}

/** Infer a lowercase `quotapus` subscription identifier from a model name when unambiguous. */
export function inferSubscriptionFromModel(model: string | undefined): string | undefined {
  if (!model) return undefined
  const lower = model.trim().toLowerCase()
  if (!lower) return undefined
  if (lower.includes("minimax")) return "minimax"
  if (
    lower.includes("claude") ||
    lower.includes("anthropic") ||
    /^(?:sonnet|opus|haiku)(?:$|-)/.test(lower)
  ) {
    return "claude"
  }
  if (lower.includes("gemini") || lower.includes("google")) return "google"
  if (
    lower.includes("openai") ||
    lower.includes("codex") ||
    lower.startsWith("gpt-") ||
    /^o[134](?:$|-)/.test(lower)
  ) {
    return "openai"
  }
  return undefined
}

/**
 * Build a strictly non-sensitive task observation payload for a newly completed task.
 *
 * Returns `undefined` when the task was not newly completed or has no valid bound session.
 */
export function buildTaskObservationPayload(input: {
  readonly task: Task
  readonly before?: Task
  readonly sessionId?: string
}): TaskObservationPayload | undefined {
  const { task, before } = input
  if (task.resolution !== "completed") return undefined
  if (before && isTerminalStatus(before.status)) return undefined

  const boundSession =
    input.sessionId?.trim() ||
    before?.claim?.sessionId?.trim() ||
    task.claim?.sessionId?.trim()
  if (!boundSession || !IDENTIFIER_RE.test(boundSession)) return undefined

  const taskClass = deriveTaskClass(task)
  const rawProject = task.project?.trim()
  const project = rawProject && IDENTIFIER_RE.test(rawProject) ? rawProject : undefined

  const rawModel = task.batch?.model?.trim()
  const model = rawModel && IDENTIFIER_RE.test(rawModel) ? rawModel : undefined
  const rawSub = inferSubscriptionFromModel(model)
  const subscription = rawSub && SUBSCRIPTION_ID_RE.test(rawSub) ? rawSub : undefined

  const rawMeasured =
    task.batch?.measuredUse?.state === "known" ? task.batch.measuredUse.shareLeft : undefined
  const measuredWeeklyShare =
    typeof rawMeasured === "number" &&
    Number.isFinite(rawMeasured) &&
    rawMeasured > 0 &&
    rawMeasured <= 1
      ? rawMeasured
      : undefined

  const startedAt = normalizeIso(
    before?.claim?.claimedAt ?? task.claim?.claimedAt ?? task.batch?.shareLeftAtClaim?.readAt,
  )
  const finishedAt = normalizeIso(task.closedAt)

  return {
    taskClass,
    ...(project ? { project } : {}),
    sessionId: boundSession,
    ...(subscription ? { subscription } : {}),
    ...(model ? { model } : {}),
    ...(measuredWeeklyShare !== undefined ? { measuredWeeklyShare } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
  }
}

/**
 * Resolve the optional `quotapus` HTTP target for pushing task observations.
 *
 * Precedence:
 * 1. `RATTORNEY_QUOTAPUS_URL` (`""` disables pushing completely).
 * 2. `QUOTAPUS_REMOTE_URL` (`""` opts out of auto-discovery).
 * 3. `$XDG_CONFIG_HOME/quotapus/remote.env` (`~/.config/quotapus/remote.env`).
 * 4. Registered and enabled `tools.quotapus` in `cmoniq-tools.json` + local `quotapus/config.json` port.
 *
 * Returns `undefined` when `quotapus` is neither configured nor registered so standalone users
 * make zero network calls.
 */
export function resolveQuotapusObservationTarget(
  env: NodeJS.ProcessEnv = process.env,
): QuotapusObservationTarget | undefined {
  const headers = buildQuotapusRequestHeaders({ env })
  const apiToken = headers?.authorization?.replace(/^Bearer\s+/i, "").trim() || undefined

  if (Object.prototype.hasOwnProperty.call(env, "RATTORNEY_QUOTAPUS_URL")) {
    const raw = (env.RATTORNEY_QUOTAPUS_URL ?? "").trim()
    if (raw.length === 0) return undefined
    return { baseUrl: raw.replace(/\/+$/, ""), ...(apiToken ? { apiToken } : {}) }
  }
  if (Object.prototype.hasOwnProperty.call(env, "QUOTAPUS_REMOTE_URL")) {
    const raw = (env.QUOTAPUS_REMOTE_URL ?? "").trim()
    if (raw.length === 0) return undefined
    return { baseUrl: raw.replace(/\/+$/, ""), ...(apiToken ? { apiToken } : {}) }
  }

  const remoteEnv = readQuotapusRemoteEnv(env)
  if (remoteEnv?.remoteUrl) {
    return {
      baseUrl: remoteEnv.remoteUrl,
      ...(apiToken ?? remoteEnv.apiToken ? { apiToken: apiToken ?? remoteEnv.apiToken } : {}),
    }
  }

  const registered = readRegisteredQuotapus(env)
  if (!registered || registered.enabled === false) return undefined
  const localPort = readLocalQuotapusPort(env) ?? DEFAULT_LOCAL_QUOTAPUS_PORT
  return { baseUrl: `http://127.0.0.1:${localPort}`, ...(apiToken ? { apiToken } : {}) }
}

/**
 * Best-effort push a completed-task observation to `quotapus` `POST /v1/estimates/observations`.
 *
 * Never throws, never writes warnings/stderr, and returns `false` silently when `quotapus` is
 * absent, unreachable, or returns a non-2xx response.
 */
export async function pushTaskObservationToQuotapus(
  payload: TaskObservationPayload,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
  } = {},
): Promise<boolean> {
  const target = resolveQuotapusObservationTarget(options.env)
  if (!target) return false
  const fetchFn = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? OBSERVATION_PUSH_TIMEOUT_MS
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (target.apiToken) headers["authorization"] = `Bearer ${target.apiToken}`
  try {
    connectTo("quotapus", "http")
    const response = await fetchFn(`${target.baseUrl}/v1/estimates/observations`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response.ok
  } catch {
    return false
  }
}

/** Best-effort report a newly completed task to quotapus, swallowing any reporter/network errors. */
export async function reportCompletedTaskObservation(input: {
  readonly task: Task
  readonly before?: Task
  readonly sessionId?: string
  readonly reporter?: TaskObservationReporter
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
}): Promise<void> {
  const observation = buildTaskObservationPayload({
    task: input.task,
    before: input.before,
    sessionId: input.sessionId,
  })
  if (!observation) return
  if (input.reporter) {
    try {
      await input.reporter(observation)
    } catch {
      // Fail open silently per SRQ-RAT-233.
    }
    return
  }
  await pushTaskObservationToQuotapus(observation, {
    ...(input.env ? { env: input.env } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })
}

function normalizeIso(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const ms = Date.parse(raw)
  if (Number.isNaN(ms)) return undefined
  return new Date(ms).toISOString()
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  const commentIdx = trimmed.search(/[\t ]#/)
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim()
}

function readQuotapusRemoteEnv(
  env: NodeJS.ProcessEnv,
): { readonly remoteUrl?: string; readonly apiToken?: string } | undefined {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const home = env.HOME?.trim()
  const filePath = xdg
    ? join(xdg, "quotapus", QUOTAPUS_REMOTE_ENV_FILENAME)
    : home
      ? join(home, ".config", "quotapus", QUOTAPUS_REMOTE_ENV_FILENAME)
      : undefined
  if (!filePath || !existsSync(filePath)) return undefined
  try {
    let remoteUrl: string | undefined
    let apiToken: string | undefined
    for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?(QUOTAPUS_REMOTE_URL|QUOTAPUS_API_TOKEN)\s*=\s*(.*)$/.exec(line)
      if (!match?.[1]) continue
      const value = unquoteEnvValue(match[2] ?? "")
      if (match[1] === "QUOTAPUS_REMOTE_URL") {
        remoteUrl = /^https?:\/\/[^\s]+$/.test(value) ? value.replace(/\/+$/, "") : undefined
      } else {
        apiToken = value.length > 0 ? value : undefined
      }
    }
    return {
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(apiToken ? { apiToken } : {}),
    }
  } catch {
    return undefined
  }
}

function readRegisteredQuotapus(env: NodeJS.ProcessEnv): { readonly enabled?: boolean } | undefined {
  try {
    return readCmoniqToolEntry(cmoniqToolsPath(env), QUOTAPUS_TOOL)
  } catch {
    return undefined
  }
}

function readLocalQuotapusPort(env: NodeJS.ProcessEnv): number | undefined {
  const configFile = env.QUOTAPUS_CONFIG?.trim() || join(xdgConfigHome(env), "quotapus", "config.json")
  if (!existsSync(configFile)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    const port = parsed["port"]
    if (typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return port
    }
  } catch {
    // Ignore unreadable local quotapus config.
  }
  return undefined
}
