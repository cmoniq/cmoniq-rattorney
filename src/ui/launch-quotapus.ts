import { connectTo } from "@cmoniq/cmoniq-logging"
import { buildQuotapusRequestHeaders, resolveQuotapusBaseUrl } from "../core/quotapus-limits.js"
import { readServedModels, servedModelsOfQuotapus } from "../core/quotapus-models.js"
import { findExecutable, inspectLauncher, type IdeLauncherOptions, type LauncherInfo } from "./ide-launcher.js"
import { IDE_SPECS, type LaunchIdeId } from "./launch-args.js"
import { readUiLaunchConfig, type UiLaunchConfig } from "./launch-cwd.js"
import { defaultDiscoverCliModels, mergeLaunchModels, type LaunchModelOption } from "./launch-models.js"
import {
  buildQuotapusSummary,
  type LaunchFitQuery,
  type LaunchFitSize,
  type LaunchIdeDetailedInfo,
  type LaunchOptionsResponse,
  type LaunchQuotaExclusion,
  type LaunchQuotaFitProvider,
  type LaunchQuotaFitSummary,
  type LaunchQuotaRecommendation,
  type LaunchQuotapusSummary,
  type RawAdvisePayload,
  type RawFitPayload,
  type RawLimitsPayload,
  type RawQuotapusFitInput,
  type RawQuotapusSnapshot,
} from "./launch-quotapus-summary.js"

export type {
  LaunchFitQuery,
  LaunchFitSize,
  LaunchIdeDetailedInfo,
  LaunchModelOption,
  LaunchOptionsResponse,
  LaunchQuotaExclusion,
  LaunchQuotaFitProvider,
  LaunchQuotaFitSummary,
  LaunchQuotaRecommendation,
  LaunchQuotapusSummary,
}

const QUOTAPUS_FETCH_TIMEOUT_MS = 3_500
const QUOTAPUS_CACHE_TTL_MS = 15_000
export const DEFAULT_MODELS_CACHE_TTL_MS = 6 * 60 * 60_000
const EMPTY_CLI_MODELS: ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]> = new Map()

export interface LaunchOptionsInspectorDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly launcherOptions?: IdeLauncherOptions
  readonly fetchImpl?: typeof fetch
  readonly modelsCacheTtlMs?: number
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

/** Create a cached inspector aggregating IDE availability, discovered models, and live quotapus advice. */
export function createLaunchOptionsInspector(deps: LaunchOptionsInspectorDeps = {}) {
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const fetchImpl = deps.fetchImpl ?? fetch
  const discover = deps.discoverCliModels ?? defaultDiscoverCliModels
  const modelsCacheTtlMs = deps.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS

  let cachedModels: { atMs: number; byIde: ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]> } | undefined
  let inFlightModels: Promise<ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]>> | undefined
  let cachedQuotapus: { atMs: number; snapshot: RawQuotapusSnapshot } | undefined
  let inFlightQuotapus: Promise<RawQuotapusSnapshot> | undefined

  const readModelsByIde = (
    launcher: LauncherInfo,
    config: UiLaunchConfig,
    forceRefresh: boolean,
  ): Promise<ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]>> => {
    if (!forceRefresh && cachedModels && now() - cachedModels.atMs < modelsCacheTtlMs) {
      return Promise.resolve(cachedModels.byIde)
    }
    if (inFlightModels) return inFlightModels
    const resolveBinary = deps.launcherOptions?.resolveBinary ?? findExecutable
    let pending!: Promise<ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]>>
    pending = (async () => {
      try {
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
      } finally {
        if (inFlightModels === pending) inFlightModels = undefined
      }
    })()
    inFlightModels = pending
    return pending
  }

  const fetchRawQuotapus = (forceRefresh: boolean): Promise<RawQuotapusSnapshot> => {
    if (!forceRefresh && cachedQuotapus && now() - cachedQuotapus.atMs < QUOTAPUS_CACHE_TTL_MS) {
      return Promise.resolve(cachedQuotapus.snapshot)
    }
    if (inFlightQuotapus) return inFlightQuotapus
    let pending!: Promise<RawQuotapusSnapshot>
    pending = (async () => {
      try {
        const baseUrl = resolveQuotapusBaseUrl(env)
        const safeUrl = sanitizeBaseUrl(baseUrl)
        const headers = buildQuotapusRequestHeaders({ env })
        const readAtFallback = new Date(now()).toISOString()

        const [adviseOutcome, limitsOutcome, servedOutcome] = await Promise.all([
          (async (): Promise<{ ok: true; data: RawAdvisePayload } | { ok: false; reason: string }> => {
            try {
              connectTo("quotapus", "http")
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

        const snapshot: RawQuotapusSnapshot = {
          safeUrl,
          readAtFallback,
          adviseOutcome,
          limitsOutcome,
          servedModels,
        }
        cachedQuotapus = { atMs: now(), snapshot }
        return snapshot
      } finally {
        if (inFlightQuotapus === pending) inFlightQuotapus = undefined
      }
    })()
    inFlightQuotapus = pending
    return pending
  }

  const buildDetailedIdes = (
    launcher: LauncherInfo,
    config: UiLaunchConfig,
    cliByIde: ReadonlyMap<LaunchIdeId, readonly LaunchModelOption[]>,
    served: readonly string[],
  ): LaunchIdeDetailedInfo[] =>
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

  const fetchFitAnswer = async (fitQuery: LaunchFitQuery): Promise<RawQuotapusFitInput> => {
    const baseUrl = resolveQuotapusBaseUrl(env)
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(buildQuotapusRequestHeaders({ env }) ?? {}),
    }
    const body: Record<string, unknown> = {
      ...(fitQuery.provider ? { provider: fitQuery.provider } : {}),
      ...(fitQuery.taskClass ? { taskClass: fitQuery.taskClass } : {}),
      ...(fitQuery.project ? { project: fitQuery.project } : {}),
      ...(fitQuery.size ? { size: fitQuery.size } : {}),
      ...(fitQuery.estimatedTokens !== undefined ? { estimatedTokens: fitQuery.estimatedTokens } : {}),
      ...(fitQuery.roomEstimate !== undefined ? { roomEstimate: fitQuery.roomEstimate } : {}),
    }
    try {
      connectTo("quotapus", "http")
      const response = await fetchImpl(`${baseUrl}/v1/fit`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(QUOTAPUS_FETCH_TIMEOUT_MS),
      })
      if (!response.ok) {
        return {
          query: fitQuery,
          outcome: { ok: false, reason: `quotapus /v1/fit answered HTTP ${response.status}` },
        }
      }
      return { query: fitQuery, outcome: { ok: true, data: (await response.json()) as RawFitPayload } }
    } catch (err) {
      return {
        query: fitQuery,
        outcome: { ok: false, reason: err instanceof Error ? err.message : String(err) },
      }
    }
  }

  return {
    async inspectQuotapus(forceRefresh = false): Promise<LaunchQuotapusSummary> {
      const config = deps.launcherOptions?.config ?? readUiLaunchConfig(env)
      const launcher = inspectLauncher({ ...deps.launcherOptions, env, config })
      const snapshot = await fetchRawQuotapus(forceRefresh)
      const ides = buildDetailedIdes(launcher, config, cachedModels?.byIde ?? EMPTY_CLI_MODELS, snapshot.servedModels)
      return buildQuotapusSummary(snapshot, ides, now())
    },

    async inspect(forceRefresh = false, fitQuery?: LaunchFitQuery): Promise<LaunchOptionsResponse> {
      const config = deps.launcherOptions?.config ?? readUiLaunchConfig(env)
      const launcher = inspectLauncher({ ...deps.launcherOptions, env, config })
      const [cliByIde, snapshot, fitInput] = await Promise.all([
        readModelsByIde(launcher, config, forceRefresh),
        fetchRawQuotapus(forceRefresh),
        fitQuery ? fetchFitAnswer(fitQuery) : Promise.resolve(undefined),
      ])
      const ides = buildDetailedIdes(launcher, config, cliByIde, snapshot.servedModels)
      const quotapus = buildQuotapusSummary(snapshot, ides, now(), fitInput)
      return { readOnly: true, launcher, ides, quotapus }
    },
  }
}
