import type { LaunchIdeId } from "./launch-args.js"
import { ideForSubscription, pickSuggestedModel } from "./launch-models.js"
import type { LaunchIdeDetailedInfo } from "./launch-quotapus-summary.js"

export type LaunchFitSize = "S" | "M" | "L" | "XL"
export type LaunchFitVerdict = "allow" | "refuse_fit" | "unknown"
export type LaunchFitTightWindow = "5h" | "week" | "lease" | "unknown" | null

export interface LaunchFitQuery {
  readonly taskClass?: string
  readonly project?: string
  readonly size?: LaunchFitSize
  readonly estimatedTokens?: number
  readonly roomEstimate?: number
  readonly provider?: string
}

export interface LaunchQuotaFitProvider {
  readonly subscription: string
  readonly label: string
  readonly pool?: string
  readonly ide?: LaunchIdeId
  readonly suggestedModel?: string
  readonly canFinish: boolean
  readonly verdict: LaunchFitVerdict
  readonly requiredShare?: number
  readonly remaining5hShare?: number
  readonly remainingWeekShare?: number
  readonly tightWindow: LaunchFitTightWindow
  readonly nextResetAt?: string
  readonly reason: string
}

export interface LaunchQuotaFitSummary {
  readonly state: "evaluated" | "unavailable"
  readonly verdict?: LaunchFitVerdict
  readonly canFinish?: boolean
  readonly safetyFactor?: number
  readonly query: LaunchFitQuery
  readonly providers: readonly LaunchQuotaFitProvider[]
  readonly recommendedAlternatives: readonly LaunchQuotaFitProvider[]
  readonly reason: string
}

export interface RawFitCandidate {
  subscription?: string
  label?: string
  pool?: string
  canFinish?: boolean
  verdict?: string
  requiredShare?: number
  remaining5hShare?: number
  remainingWeekShare?: number
  tightWindow?: string | null
  nextResetAt?: string
  reason?: string
}

export interface RawFitPayload {
  verdict?: string
  canFinish?: boolean
  safetyFactor?: number
  preferred?: RawFitCandidate
  recommendedAlternatives?: RawFitCandidate[]
  excluded?: RawFitCandidate[]
  reason?: string
}

export interface RawQuotapusFitInput {
  readonly query: LaunchFitQuery
  readonly outcome: { readonly ok: true; readonly data: RawFitPayload } | { readonly ok: false; readonly reason: string }
}

function normalizeFitVerdict(raw: string | undefined): LaunchFitVerdict {
  if (raw === "allow" || raw === "refuse_fit" || raw === "unknown") return raw
  return "unknown"
}

function normalizeTightWindow(raw: string | null | undefined): LaunchFitTightWindow {
  if (raw === "5h" || raw === "week" || raw === "lease" || raw === "unknown") return raw
  return null
}

/** Normalize a raw `POST /v1/fit` response into UI-ready per-provider fit states and fitting alternatives. */
export function buildFitSummary(
  fitInput: RawQuotapusFitInput,
  byIdeId: ReadonlyMap<LaunchIdeId, LaunchIdeDetailedInfo>,
  servedModels: readonly string[],
): LaunchQuotaFitSummary {
  if (!fitInput.outcome.ok) {
    return {
      state: "unavailable",
      query: fitInput.query,
      providers: [],
      recommendedAlternatives: [],
      reason: fitInput.outcome.reason,
    }
  }
  const raw = fitInput.outcome.data
  const toProvider = (entry: RawFitCandidate, defaultCanFinish: boolean): LaunchQuotaFitProvider | undefined => {
    const sub = entry.subscription?.trim()
    if (!sub) return undefined
    const mappedIde = ideForSubscription(sub)
    const ideModels = mappedIde ? (byIdeId.get(mappedIde)?.models ?? []) : []
    const suggestedModel = mappedIde ? pickSuggestedModel(sub, ideModels, servedModels) : undefined
    const verdict = normalizeFitVerdict(entry.verdict)
    const canFinish = typeof entry.canFinish === "boolean" ? entry.canFinish : defaultCanFinish && verdict === "allow"
    return {
      subscription: sub,
      label: entry.label?.trim() || sub,
      ...(entry.pool?.trim() ? { pool: entry.pool.trim() } : {}),
      ...(mappedIde ? { ide: mappedIde } : {}),
      ...(suggestedModel ? { suggestedModel } : {}),
      canFinish,
      verdict,
      ...(typeof entry.requiredShare === "number" ? { requiredShare: entry.requiredShare } : {}),
      ...(typeof entry.remaining5hShare === "number" ? { remaining5hShare: entry.remaining5hShare } : {}),
      ...(typeof entry.remainingWeekShare === "number" ? { remainingWeekShare: entry.remainingWeekShare } : {}),
      tightWindow: normalizeTightWindow(entry.tightWindow),
      ...(typeof entry.nextResetAt === "string" && entry.nextResetAt.trim() ? { nextResetAt: entry.nextResetAt } : {}),
      reason: entry.reason?.trim() || (canFinish ? "Fits available quota" : "Insufficient quota to finish"),
    }
  }

  const alternatives = (raw.recommendedAlternatives ?? [])
    .map((entry) => toProvider(entry, true))
    .filter((entry): entry is LaunchQuotaFitProvider => entry !== undefined && entry.canFinish)

  const byKey = new Map<string, LaunchQuotaFitProvider>()
  const addProvider = (entry: LaunchQuotaFitProvider | undefined): void => {
    if (!entry) return
    const key = `${entry.subscription}:${entry.pool ?? ""}`
    const existing = byKey.get(key)
    if (!existing || (!existing.canFinish && entry.canFinish)) byKey.set(key, entry)
  }
  if (raw.preferred) addProvider(toProvider(raw.preferred, raw.preferred.canFinish === true))
  for (const alt of alternatives) addProvider(alt)
  for (const ex of raw.excluded ?? []) addProvider(toProvider(ex, false))

  const verdict = normalizeFitVerdict(raw.verdict)
  return {
    state: "evaluated",
    verdict,
    canFinish: typeof raw.canFinish === "boolean" ? raw.canFinish : verdict === "allow",
    ...(typeof raw.safetyFactor === "number" ? { safetyFactor: raw.safetyFactor } : {}),
    query: fitInput.query,
    providers: [...byKey.values()],
    recommendedAlternatives: alternatives,
    reason: raw.reason?.trim() || (verdict === "allow" ? "Task fits available quota" : "Task may not fit available quota"),
  }
}
