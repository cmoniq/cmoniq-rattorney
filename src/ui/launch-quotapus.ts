import { buildQuotapusRequestHeaders, resolveQuotapusBaseUrl } from "../core/quotapus-limits.js"
import { readServedModels, servedModelsOfQuotapus } from "../core/quotapus-models.js"
import { findExecutable, inspectLauncher, type IdeLauncherOptions, type LauncherInfo } from "./ide-launcher.js"
import { IDE_SPECS, type LaunchIdeCapabilities, type LaunchIdeId } from "./launch-args.js"
import { readUiLaunchConfig, type UiLaunchConfig } from "./launch-cwd.js"
import {
  defaultDiscoverCliModels,
  ideForSubscription,
  mergeLaunchModels,
  pickSuggestedModel,
  type LaunchModelOption,
} from "./launch-models.js"

export type { LaunchModelOption }

const QUOTAPUS_FETCH_TIMEOUT_MS = 3_500
const QUOTAPUS_CACHE_TTL_MS = 15_000
const MODELS_CACHE_TTL_MS = 5 * 60_000

export interface LaunchIdeDetailedInfo {
  readonly id: LaunchIdeId
  readonly label: string
  readonly shortLabel: string
  readonly available: boolean
  readonly subscriptionId: string
  readonly capabilities: LaunchIdeCapabilities
  readonly models: readonly LaunchModelOption[]
  readonly defaultModel?: string
}

export interface LaunchQuotaRecommendation {
  readonly rank: number
  readonly subscription: string
  readonly label: string
  readonly pool: string
  readonly ide?: LaunchIdeId
  readonly suggestedModel?: string
  readonly usableShareLeft: number
  readonly weekShareLeft?: number
  readonly weekResetHours?: number
  readonly fiveHourShareLeft?: number
  readonly fiveHourResetHours?: number
  readonly fiveHourActive: boolean
  readonly fiveHourIdle?: boolean
  readonly weeklyPressurePerHour?: number
  readonly burnRatePerHour?: number
  readonly projectedUnusedAtReset?: number
  readonly projectedDepletionHours?: number
  readonly paceStatus?: string
  readonly burnReason?: string
  readonly reason: string
}

export interface LaunchQuotaExclusion {
  readonly subscription: string
  readonly label: string
  readonly pool?: string
  readonly ide?: LaunchIdeId
  readonly kind: string
  readonly reason: string
  readonly weekShareLeft?: number
  readonly weekResetHours?: number
  readonly fiveHourShareLeft?: number
  readonly fiveHourResetHours?: number
}

export interface LaunchQuotapusSummary {
  readonly state: "online" | "offline"
  readonly baseUrl: string
  readonly readAt: string
  readonly strategy?: string
  readonly paceAdjusted?: boolean
  readonly servedModels: readonly string[]
  readonly recommended: readonly LaunchQuotaRecommendation[]
  readonly excluded: readonly LaunchQuotaExclusion[]
  readonly topSuggestion?: {
    readonly ide: LaunchIdeId
    readonly model?: string
    readonly subscription: string
    readonly label: string
    readonly reason: string
  }
  readonly reason?: string
}

export interface LaunchOptionsResponse {
  readonly readOnly: true
  readonly launcher: LauncherInfo
  readonly ides: readonly LaunchIdeDetailedInfo[]
  readonly quotapus: LaunchQuotapusSummary
}

export interface LaunchOptionsInspectorDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly launcherOptions?: IdeLauncherOptions
  readonly fetchImpl?: typeof fetch
  readonly discoverCliModels?: (
    ide: LaunchIdeId,
    binary: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<readonly LaunchModelOption[]>
}

function sanitizeBaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ""
    parsed.password = ""
    return parsed.toString().replace(/\/+$/, "")
  } catch {
    return rawUrl
  }
}

interface RawAdviseCandidate {
  rank?: number
  subscription?: string
  label?: string
  pool?: string
  usableShareLeft?: number
  weeklyPressurePerHour?: number
  fiveHourActive?: boolean
  week?: { shareLeft?: number; hoursUntilReset?: number; idle?: boolean }
  fiveHour?: { shareLeft?: number; hoursUntilReset?: number; idle?: boolean }
  burn?: {
    paceStatus?: string
    burnRatePerHour?: number
    projectedUnusedAtReset?: number
    projectedDepletionHours?: number
    reason?: string
  }
  reason?: string
}

interface RawLimitsWindow {
  model?: string
  window?: string
  state?: string
  shareLeft?: number
  resetAt?: string
}

interface RawLimitsPayload {
  subscriptions?: Array<{ id?: string; windows?: RawLimitsWindow[] }>
}

interface RawAdviseExclusion {
  subscription?: string
  label?: string
  pool?: string
  kind?: string
  reason?: string
}

interface RawAdvisePayload {
  readAt?: string
  strategy?: string
  paceAdjusted?: boolean
  recommended?: RawAdviseCandidate[]
  excluded?: RawAdviseExclusion[]
}

/** Create a cached inspector aggregating IDE availability, discovered models, and live quotapus advice. */
export function createLaunchOptionsInspector(deps: LaunchOptionsInspectorDeps = {}) {
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const fetchImpl = deps.fetchImpl ?? fetch
  const discover = deps.discoverCliModels ?? defaultDiscoverCliModels

  let cachedModels: { atMs: number; byIde: ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]> } | undefined
  let cachedQuotapus: { atMs: number; summary: LaunchQuotapusSummary } | undefined

  const readModelsByIde = async (
    launcher: LauncherInfo,
    config: UiLaunchConfig,
    forceRefresh: boolean,
  ): Promise<ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]>> => {
    if (!forceRefresh && cachedModels && now() - cachedModels.atMs < MODELS_CACHE_TTL_MS) {
      return cachedModels.byIde
    }
    const resolveBinary = deps.launcherOptions?.resolveBinary ?? findExecutable
    const entries = await Promise.all(
      IDE_SPECS.map(async (spec) => {
        const ideInfo = launcher.ides.find((item) => item.id === spec.id)
        if (!ideInfo?.available) return [spec.id, [] as readonly LaunchModelOption[]] as const
        const command = config.ides?.[spec.id]?.command ?? spec.defaultCommand
        const binary = resolveBinary(command, env)
        if (!binary) return [spec.id, [] as readonly LaunchModelOption[]] as const
        return [spec.id, await discover(spec.id, binary, env)] as const
      }),
    )
    const byIde = new Map<LaunchIdeId, readonly LaunchModelOption[]>(entries)
    cachedModels = { atMs: now(), byIde }
    return byIde
  }

  const readQuotapus = async (
    idesDetailed: readonly LaunchIdeDetailedInfo[],
    forceRefresh: boolean,
  ): Promise<LaunchQuotapusSummary> => {
    if (!forceRefresh && cachedQuotapus && now() - cachedQuotapus.atMs < QUOTAPUS_CACHE_TTL_MS) {
      return cachedQuotapus.summary
    }
    const baseUrl = resolveQuotapusBaseUrl(env)
    const safeUrl = sanitizeBaseUrl(baseUrl)
    const headers = buildQuotapusRequestHeaders({ env })
    const readAtFallback = new Date(now()).toISOString()

    const [adviseOutcome, limitsOutcome, servedOutcome] = await Promise.all([
      (async (): Promise<{ ok: true; data: RawAdvisePayload } | { ok: false; reason: string }> => {
        try {
          const response = await fetchImpl(`${baseUrl}/v1/advise`, {
            ...(headers ? { headers } : {}),
            signal: AbortSignal.timeout(QUOTAPUS_FETCH_TIMEOUT_MS),
          })
          if (!response.ok) return { ok: false, reason: `quotapus answered HTTP ${response.status}` }
          return { ok: true, data: (await response.json()) as RawAdvisePayload }
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) }
        }
      })(),
      (async (): Promise<RawLimitsPayload | undefined> => {
        try {
          const response = await fetchImpl(`${baseUrl}/limits`, {
            ...(headers ? { headers } : {}),
            signal: AbortSignal.timeout(QUOTAPUS_FETCH_TIMEOUT_MS),
          })
          if (!response.ok) return undefined
          return (await response.json()) as RawLimitsPayload
        } catch {
          return undefined
        }
      })(),
      readServedModels({ env, fetchImpl }),
    ])

    const servedModels =
      servedOutcome.state === "known" ? servedOutcome.models : (servedModelsOfQuotapus(env) ?? [])

    if (!adviseOutcome.ok) {
      const summary: LaunchQuotapusSummary = {
        state: "offline",
        baseUrl: safeUrl,
        readAt: readAtFallback,
        servedModels,
        recommended: [],
        excluded: [],
        reason: adviseOutcome.reason,
      }
      cachedQuotapus = { atMs: now(), summary }
      return summary
    }

    const raw = adviseOutcome.data
    const byIdeId = new Map(idesDetailed.map((i) => [i.id, i]))
    const recommended: LaunchQuotaRecommendation[] = (raw.recommended ?? [])
      .filter((c) => typeof c.subscription === "string" && c.subscription.trim().length > 0)
      .map((c, idx) => {
        const sub = c.subscription!.trim()
        const mappedIde = ideForSubscription(sub)
        const ideModels = mappedIde ? (byIdeId.get(mappedIde)?.models ?? []) : []
        const suggestedModel = mappedIde ? pickSuggestedModel(sub, ideModels, servedModels) : undefined
        return {
          rank: typeof c.rank === "number" ? c.rank : idx + 1,
          subscription: sub,
          label: c.label?.trim() || sub,
          pool: c.pool?.trim() || "general",
          ...(mappedIde ? { ide: mappedIde } : {}),
          ...(suggestedModel ? { suggestedModel } : {}),
          usableShareLeft: typeof c.usableShareLeft === "number" ? c.usableShareLeft : 0,
          ...(typeof c.week?.shareLeft === "number" ? { weekShareLeft: c.week.shareLeft } : {}),
          ...(typeof c.week?.hoursUntilReset === "number" ? { weekResetHours: c.week.hoursUntilReset } : {}),
          ...(typeof c.fiveHour?.shareLeft === "number" ? { fiveHourShareLeft: c.fiveHour.shareLeft } : {}),
          ...(typeof c.fiveHour?.hoursUntilReset === "number"
            ? { fiveHourResetHours: c.fiveHour.hoursUntilReset }
            : {}),
          fiveHourActive: c.fiveHourActive === true,
          ...(c.fiveHour?.idle === true ? { fiveHourIdle: true } : {}),
          ...(typeof c.weeklyPressurePerHour === "number" ? { weeklyPressurePerHour: c.weeklyPressurePerHour } : {}),
          ...(typeof c.burn?.burnRatePerHour === "number" ? { burnRatePerHour: c.burn.burnRatePerHour } : {}),
          ...(typeof c.burn?.projectedUnusedAtReset === "number"
            ? { projectedUnusedAtReset: c.burn.projectedUnusedAtReset }
            : {}),
          ...(typeof c.burn?.projectedDepletionHours === "number"
            ? { projectedDepletionHours: c.burn.projectedDepletionHours }
            : {}),
          ...(c.burn?.paceStatus ? { paceStatus: c.burn.paceStatus } : {}),
          ...(c.burn?.reason ? { burnReason: c.burn.reason } : {}),
          reason: c.reason?.trim() || `${Math.round((c.usableShareLeft ?? 0) * 100)}% left`,
        }
      })

    const nowMs = now()
    const limitsByKey = new Map<string, RawLimitsWindow>()
    for (const sub of limitsOutcome?.subscriptions ?? []) {
      if (!sub.id) continue
      for (const win of sub.windows ?? []) {
        if (win.model && win.window && win.state === "known") {
          limitsByKey.set(`${sub.id}:${win.model}:${win.window}`, win)
        }
      }
    }
    const hoursUntil = (iso: string | undefined): number | undefined => {
      if (!iso) return undefined
      const diff = (Date.parse(iso) - nowMs) / 3_600_000
      return Number.isFinite(diff) && diff > 0 ? diff : undefined
    }

    const excluded: LaunchQuotaExclusion[] = (raw.excluded ?? [])
      .filter((e) => typeof e.subscription === "string" && e.kind !== "media_pool")
      .map((e) => {
        const sub = e.subscription!.trim()
        const pool = e.pool?.trim()
        const mappedIde = ideForSubscription(sub)
        const w5 = pool ? limitsByKey.get(`${sub}:${pool}:5h`) : undefined
        const ww = pool ? limitsByKey.get(`${sub}:${pool}:week`) : undefined
        const fiveHourResetHours = hoursUntil(w5?.resetAt)
        const weekResetHours = hoursUntil(ww?.resetAt)
        return {
          subscription: sub,
          label: e.label?.trim() || sub,
          ...(pool ? { pool } : {}),
          ...(mappedIde ? { ide: mappedIde } : {}),
          kind: e.kind ?? "unknown",
          reason: e.reason?.trim() || "Excluded from recommendations",
          ...(typeof ww?.shareLeft === "number" ? { weekShareLeft: ww.shareLeft } : {}),
          ...(weekResetHours !== undefined ? { weekResetHours } : {}),
          ...(typeof w5?.shareLeft === "number" ? { fiveHourShareLeft: w5.shareLeft } : {}),
          ...(fiveHourResetHours !== undefined ? { fiveHourResetHours } : {}),
        }
      })

    const topRec = recommended.find((r) => r.ide && byIdeId.get(r.ide)?.available) ?? recommended.find((r) => r.ide)
    const summary: LaunchQuotapusSummary = {
      state: "online",
      baseUrl: safeUrl,
      readAt: raw.readAt ?? readAtFallback,
      ...(raw.strategy ? { strategy: raw.strategy } : {}),
      ...(typeof raw.paceAdjusted === "boolean" ? { paceAdjusted: raw.paceAdjusted } : {}),
      servedModels,
      recommended,
      excluded,
      ...(topRec?.ide
        ? {
            topSuggestion: {
              ide: topRec.ide,
              ...(topRec.suggestedModel ? { model: topRec.suggestedModel } : {}),
              subscription: topRec.subscription,
              label: topRec.label,
              reason: topRec.reason,
            },
          }
        : {}),
    }
    cachedQuotapus = { atMs: now(), summary }
    return summary
  }

  return {
    async inspect(forceRefresh = false): Promise<LaunchOptionsResponse> {
      const config = deps.launcherOptions?.config ?? readUiLaunchConfig(env)
      const launcher = inspectLauncher({ ...deps.launcherOptions, env, config })
      const cliByIde = await readModelsByIde(launcher, config, forceRefresh)
      const fallbackServed = servedModelsOfQuotapus(env) ?? []

      const buildDetailed = (served: readonly string[]): LaunchIdeDetailedInfo[] =>
        IDE_SPECS.map((spec) => {
          const available = launcher.ides.find((i) => i.id === spec.id)?.available ?? false
          const models = mergeLaunchModels(spec.id, config, cliByIde.get(spec.id) ?? [], served)
          return {
            id: spec.id,
            label: spec.label,
            shortLabel: spec.shortLabel,
            available,
            subscriptionId: spec.subscriptionId,
            capabilities: spec.capabilities,
            models,
            ...(models[0] ? { defaultModel: models[0].id } : {}),
          }
        })

      const quotapus = await readQuotapus(buildDetailed(fallbackServed), forceRefresh)
      return { readOnly: true, launcher, ides: buildDetailed(quotapus.servedModels), quotapus }
    },
  }
}
