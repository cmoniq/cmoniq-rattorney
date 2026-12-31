/** Browser-side DTO types for two-step multi-task launching and live quotapus advice. */

export type LaunchIdeId = "opencode" | "claude-code" | "antigravity" | "codex"
export type LaunchEffort = "low" | "medium" | "high" | "xhigh" | "max"
export type LaunchMode = "default" | "accept-edits" | "auto" | "plan"
export type LaunchTarget = "interactive" | "supervisor"
export type HumanHandoverResolution = "hand-back" | "ignore-handoff"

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

/** Return the configured external dispatcher seam when explicitly enabled (`ui.launch.dispatcher.enabled === true`). */
export function getActiveDispatcher(launcher: LauncherInfo | undefined): LaunchDispatcherInfo | undefined {
  return launcher?.dispatcher?.enabled ? launcher.dispatcher : undefined
}

export interface LaunchIdeCapabilities {
  readonly supportsModel: boolean
  readonly efforts: readonly LaunchEffort[]
  readonly modes: readonly LaunchMode[]
}

export interface LaunchModelOption {
  readonly id: string
  readonly label: string
  readonly source: "cli" | "quotapus" | "config" | "default"
  readonly subscription?: string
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

export type LaunchFitVerdict = "allow" | "refuse_fit" | "unknown"
export type LaunchFitTightWindow = "5h" | "week" | "lease" | "unknown" | null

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
  readonly providers: readonly LaunchQuotaFitProvider[]
  readonly recommendedAlternatives: readonly LaunchQuotaFitProvider[]
  readonly reason: string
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

export interface LaunchTaskResponse {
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
  readonly cwdSource: "worktree" | "project" | "config"
  readonly terminal: string
  readonly pid?: number
  readonly warnings?: readonly string[]
}

export type LaunchTaskWarningKind =
  | "backlog"
  | "blocked"
  | "vetoed"
  | "human-handoff"
  | "handoff-wait"
  | "host-mismatch"
  | "predecessors"
  | "claimed"
  | "batch-race"

export interface LaunchTaskWarning {
  readonly taskId: string
  readonly shortId: string
  readonly kind: LaunchTaskWarningKind
  readonly tone: "warn" | "bad"
  readonly chipLabel: string
  readonly message: string
}

/** Minimal task snapshot held in the browser launch selection queue. */
export interface QueuedLaunchTask {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly project: string
  readonly status: string
  readonly chain?: string
  readonly batchModel?: string
  readonly claimActive?: boolean
  readonly claimSessionId?: string
  readonly claimLeaseExpiresAt?: string
  readonly unresolvedBlockersCount?: number
  readonly vetoed?: boolean
  readonly vetoReason?: string
  readonly handoff?: {
    readonly to: "agent" | "human"
    readonly summary: string
    readonly host?: string
    readonly after?: string
  }
  readonly deliveryHost?: string
}
