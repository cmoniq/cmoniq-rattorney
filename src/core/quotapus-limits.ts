/**
 * The weekly share left of the subscription of a quotapus model.
 *
 * quotapus holds the key of the subscription and answers with the room left in it; the
 * key never leaves quotapus. rattorney reads that answer at the claim and at the close of
 * a batch task (SRQ-RAT-146).
 *
 * The reading never fails the work: when quotapus does not answer, the reading says
 * `unknown` with the reason, and the claim or the close goes on.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { connectTo } from "@cmoniq/cmoniq-logging"

/** What is known about the share left of a weekly window. */
export interface ShareLeftReading {
  /** Whether the share left is known. */
  state: "known" | "unknown"
  /** The share of the weekly window that is left - only when the state is `known`. */
  shareLeft?: number
  /** Why the share is unknown - only when the state is `unknown`. */
  reason?: string
  /** When the answer was read (ISO time). */
  readAt: string
}

/** The reader of the share left - the engine takes it, so that a test can answer instead. */
export type ShareLeftReader = (model: string) => Promise<ShareLeftReading>

/** Default local base URL of quotapus when no environment override is configured. */
export const QUOTAPUS_BASE_URL = "http://127.0.0.1:8791"

/** Where quotapus answers with the room left in the subscriptions by default. */
export const QUOTAPUS_LIMITS_URL = `${QUOTAPUS_BASE_URL}/limits`

/** Optional workstation environment file shared with quotapus CLI and systemd timers. */
const QUOTAPUS_REMOTE_ENV_FILENAME = "remote.env"

/** How long rattorney waits for quotapus before it gives the reading up. */
const READ_TIMEOUT_MS = 5_000

interface QuotapusRemoteEnv {
  readonly remoteUrl?: string
  readonly apiToken?: string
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

function resolveQuotapusRemoteEnvPath(env: NodeJS.ProcessEnv): string | undefined {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  if (xdgConfig) return join(xdgConfig, "quotapus", QUOTAPUS_REMOTE_ENV_FILENAME)
  const home = env.HOME?.trim()
  if (home) return join(home, ".config", "quotapus", QUOTAPUS_REMOTE_ENV_FILENAME)
  return undefined
}

function readQuotapusRemoteEnv(env: NodeJS.ProcessEnv): QuotapusRemoteEnv | undefined {
  const filePath = resolveQuotapusRemoteEnvPath(env)
  if (!filePath || !existsSync(filePath)) return undefined
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/)
    let remoteUrl: string | undefined
    let apiToken: string | undefined
    for (const line of lines) {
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

function hasExplicitEnvKey(env: NodeJS.ProcessEnv, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined
}

/**
 * Resolve the quotapus base URL from the environment or optional `quotapus/remote.env`.
 *
 * Precedence: `RATTORNEY_QUOTAPUS_URL` (explicit rattorney/test override) ->
 * `QUOTAPUS_REMOTE_URL` (shared remote quotapus contract, SRQ-QTP-018; empty string opts out) ->
 * `$XDG_CONFIG_HOME/quotapus/remote.env` (`~/.config/quotapus/remote.env`) ->
 * local loopback default (`http://127.0.0.1:8791`).
 */
export function resolveQuotapusBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RATTORNEY_QUOTAPUS_URL?.trim()
  if (override !== undefined && override.length > 0) return override.replace(/\/+$/, "")
  if (hasExplicitEnvKey(env, "QUOTAPUS_REMOTE_URL")) {
    const remote = env.QUOTAPUS_REMOTE_URL?.trim()
    if (remote !== undefined && remote.length > 0) return remote.replace(/\/+$/, "")
    return QUOTAPUS_BASE_URL
  }
  const fromFile = readQuotapusRemoteEnv(env)
  if (fromFile?.remoteUrl) return fromFile.remoteUrl
  return QUOTAPUS_BASE_URL
}

/** The address of the subscription limits of quotapus, as the environment names it. */
export function quotapusLimitsUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${resolveQuotapusBaseUrl(env)}/limits`
}

/**
 * Build request headers for quotapus HTTP calls, attaching `Authorization: Bearer`
 * when a token is provided explicitly, via `QUOTAPUS_API_TOKEN`, or via `quotapus/remote.env`
 * when the active base URL comes from `remote.env` (SRQ-QTP-018).
 */
export function buildQuotapusRequestHeaders(options?: {
  apiToken?: string
  env?: NodeJS.ProcessEnv
}): Record<string, string> | undefined {
  if (options?.apiToken !== undefined) {
    const raw = options.apiToken.trim()
    return raw.length > 0 ? { authorization: `Bearer ${raw}` } : undefined
  }
  const env = options?.env ?? process.env
  const fromEnv = env.QUOTAPUS_API_TOKEN?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return { authorization: `Bearer ${fromEnv}` }
  }
  const override = env.RATTORNEY_QUOTAPUS_URL?.trim()
  if ((override !== undefined && override.length > 0) || hasExplicitEnvKey(env, "QUOTAPUS_REMOTE_URL")) {
    return undefined
  }
  const fromFile = readQuotapusRemoteEnv(env)
  if (fromFile?.remoteUrl && fromFile.apiToken) {
    return { authorization: `Bearer ${fromFile.apiToken}` }
  }
  return undefined
}

interface LimitsWindow {
  id?: string
  model?: string
  window?: string
  state?: string
  reason?: string
  shareLeft?: number
}

interface LimitsSubscription {
  id?: string
  label?: string
  state?: string
  reason?: string
  windows?: LimitsWindow[]
}

function unknownReading(reason: string, readAt: string): ShareLeftReading {
  return { state: "unknown", reason, readAt }
}

/**
 * Find the subscription that holds a model.
 *
 * The models of quotapus carry the name of their provider, and the subscriptions are
 * named after the providers - so the subscription of a model is the one whose name the
 * model carries.
 */
function findSubscription(subscriptions: LimitsSubscription[], model: string): LimitsSubscription | undefined {
  const name = model.trim().toLowerCase()
  if (!name) return undefined
  return subscriptions.find((subscription) => {
    const id = (subscription.id ?? "").toLowerCase()
    const label = (subscription.label ?? "").toLowerCase()
    return (id !== "" && name.includes(id)) || (label !== "" && name.includes(label))
  })
}

/**
 * Read the share left of the weekly window of the subscription of a model.
 *
 * The weekly window of the text models of MiniMax is `general:week`; a subscription
 * without a weekly window leaves the reading unknown, with the reason of the answer.
 */
export async function readQuotapusWeeklyShare(
  model: string,
  options?: {
    url?: string
    apiToken?: string
    env?: NodeJS.ProcessEnv
    fetchImpl?: typeof fetch
    now?: Date
  },
): Promise<ShareLeftReading> {
  const now = options?.now ?? new Date()
  const readAt = now.toISOString()
  const url = options?.url ?? quotapusLimitsUrl(options?.env)
  const headers = buildQuotapusRequestHeaders(options)
  const doFetch = options?.fetchImpl ?? fetch
  let answer: unknown
  try {
    connectTo("quotapus", "http")
    const response = await doFetch(url, {
      ...(headers !== undefined ? { headers } : {}),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    })
    if (!response.ok) {
      return unknownReading(`quotapus answered ${response.status} for ${url}.`, readAt)
    }
    answer = await response.json()
  } catch (err) {
    return unknownReading(`quotapus did not answer: ${err instanceof Error ? err.message : String(err)}`, readAt)
  }
  const subscriptions = (answer as { subscriptions?: LimitsSubscription[] })?.subscriptions
  if (!Array.isArray(subscriptions)) {
    return unknownReading(`The answer of quotapus carries no subscriptions.`, readAt)
  }
  const subscription = findSubscription(subscriptions, model)
  if (!subscription) {
    return unknownReading(`quotapus knows no subscription for the model ${model}.`, readAt)
  }
  if (subscription.state === "unknown") {
    return unknownReading(subscription.reason ?? `quotapus does not know the room of ${model}.`, readAt)
  }
  const windows = subscription.windows ?? []
  const weekly = windows.find((window) => window.window === "week" && window.model === "general")
    ?? windows.find((window) => window.window === "week")
  if (!weekly) {
    return unknownReading(`quotapus names no weekly window for the model ${model}.`, readAt)
  }
  if (weekly.state === "unknown") {
    return unknownReading(weekly.reason ?? `quotapus does not know the weekly room of ${model}.`, readAt)
  }
  if (typeof weekly.shareLeft !== "number" || !Number.isFinite(weekly.shareLeft)) {
    return unknownReading(`The weekly window of ${model} carries no share left.`, readAt)
  }
  return { state: "known", shareLeft: weekly.shareLeft, readAt }
}
