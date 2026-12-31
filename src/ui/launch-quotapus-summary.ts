import type { LauncherInfo } from "./ide-launcher.js"
import type { LaunchIdeCapabilities, LaunchIdeId } from "./launch-args.js"
import { ideForSubscription, pickSuggestedModel, type LaunchModelOption } from "./launch-models.js"
import {
  buildFitSummary,
  type LaunchFitQuery,
  type LaunchFitSize,
  type LaunchFitTightWindow,
  type LaunchFitVerdict,
  type LaunchQuotaFitProvider,
  type LaunchQuotaFitSummary,
  type RawFitCandidate,
  type RawFitPayload,
  type RawQuotapusFitInput,
} from "./launch-quotapus-fit.js"

export type {
  LaunchFitQuery,
  LaunchFitSize,
  LaunchFitTightWindow,
  LaunchFitVerdict,
  LaunchQuotaFitProvider,
  LaunchQuotaFitSummary,
  RawFitCandidate,
  RawFitPayload,
  RawQuotapusFitInput,
}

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
  readonly fit?: LaunchQuotaFitSummary
  readonly reason?: string
}

export interface LaunchOptionsResponse {
  readonly readOnly: true
  readonly launcher: LauncherInfo
  readonly ides: readonly LaunchIdeDetailedInfo[]
  readonly quotapus: LaunchQuotapusSummary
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

export interface RawLimitsPayload {
  subscriptions?: Array<{ id?: string; windows?: RawLimitsWindow[] }>
}

interface RawAdviseExclusion {
  subscription?: string
  label?: string
  pool?: string
  kind?: string
  reason?: string
}

export interface RawAdvisePayload {
  readAt?: string
  strategy?: string
  paceAdjusted?: boolean
  recommended?: RawAdviseCandidate[]
  excluded?: RawAdviseExclusion[]
}

export interface RawQuotapusSnapshot {
  readonly safeUrl: string
  readonly readAtFallback: string
  readonly adviseOutcome: { ok: true; data: RawAdvisePayload } | { ok: false; reason: string }
  readonly limitsOutcome: RawLimitsPayload | undefined
  readonly servedModels: readonly string[]
}

/** Derive a UI-ready quotapus summary by combining a raw quotapus snapshot with IDE model catalogs. */
export function buildQuotapusSummary(
  snapshot: RawQuotapusSnapshot,
  idesDetailed: readonly LaunchIdeDetailedInfo[],
  nowMs: number,
  fitInput?: RawQuotapusFitInput,
): LaunchQuotapusSummary {
  const { safeUrl, readAtFallback, adviseOutcome, limitsOutcome, servedModels } = snapshot
  const byIdeId = new Map(idesDetailed.map((i) => [i.id, i]))
  const fit = fitInput ? buildFitSummary(fitInput, byIdeId, servedModels) : undefined
  if (!adviseOutcome.ok) {
    return {
      state: "offline",
      baseUrl: safeUrl,
      readAt: readAtFallback,
      servedModels,
      recommended: [],
      excluded: [],
      ...(fit ? { fit } : {}),
      reason: adviseOutcome.reason,
    }
  }

  const raw = adviseOutcome.data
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
  return {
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
    ...(fit ? { fit } : {}),
  }
}
