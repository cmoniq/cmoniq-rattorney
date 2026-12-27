/** Browser-side DTO types matching `GET /api/tasks` and `GET /api/tasks/:id`. */
import type { LauncherInfo } from "./launch-types.js"
import type { BackendTopologyStatus } from "./render-backend.js"
export type {
  LaunchEffort,
  LaunchIdeCapabilities,
  LaunchIdeDetailedInfo,
  LaunchIdeId,
  LaunchIdeInfo,
  LaunchMode,
  LaunchModelOption,
  LaunchOptionsResponse,
  LaunchQuotaExclusion,
  LaunchQuotaRecommendation,
  LaunchQuotapusSummary,
  LaunchTaskResponse,
  LaunchTaskWarning,
  LaunchTaskWarningKind,
  LauncherInfo,
  QueuedLaunchTask,
} from "./launch-types.js"

export type TaskStatus =
  | "backlog"
  | "open"
  | "ongoing"
  | "blocked"
  | "resolved"
  | "dropped"
  | "declined"
  | "superseded"

export type VerificationStatus = "pending" | "passed" | "failed" | "skipped"
export type FocusStepStatus = "pending" | "active" | "completed" | "skipped"
export type TaskNoteKind = "handoff" | "problem" | "info"
export type ViewMode = "requests" | "tickets" | "chains" | "board" | "planned" | "closed" | "changes" | "table" | "incidents" | "memories"
export type WorkspaceId = "requests" | "tasks" | "delivery" | "incidents" | "memories"
export type SortMode = "status" | "updated" | "created" | "project" | "title"
export type GroupByMode = "" | "project" | "tag"
export type UpdatedWindow = "" | "24h" | "7d" | "30d"
export type BatchFilterMode = "" | "batch" | "manual"
export type ClaimFilterMode = "" | "claimed" | "unclaimed"
export type AnalyticsWindow = "14" | "30" | "all"
export type ChainFilterMode = "active" | "feature" | "special" | "blocked" | "completed" | "all"

export interface TaskRef {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
}

export interface TaskClaim {
  readonly sessionId: string
  readonly worktree?: string
  readonly branch?: string
  readonly claimedAt: string
  readonly leaseExpiresAt: string
  readonly attempt: number
}

export interface RoomPlanWindow {
  readonly start: string
  readonly end: string
}

export interface RoomPlan {
  readonly kind: "windows" | "next-week" | "unknown" | "unconfigured-model"
  readonly windows?: readonly RoomPlanWindow[]
  readonly reason?: string
  readonly writtenAt: string
}

export interface ShareLeftReading {
  readonly shareLeft: number
  readonly readAt: string
}

export interface TaskBatchSummary {
  readonly model: string
  readonly roomEstimate: number
  readonly roomPlanKind?: RoomPlan["kind"]
  readonly roomPlan?: RoomPlan
  readonly readyNow?: boolean
}

export interface TaskBatchDetail {
  readonly model: string
  readonly roomEstimate: number
  readonly roomPlan?: RoomPlan
  readonly shareLeftAtClaim?: ShareLeftReading
  readonly shareLeftAtClose?: ShareLeftReading
  readonly measuredUse?: ShareLeftReading
}

export interface TaskDelivery {
  readonly next: "implement" | "verify" | "land" | "activate" | "close"
  readonly branch: string
  readonly worktree: string
  readonly host?: string
  readonly headSha?: string
  readonly landedSha?: string
  readonly retryRefresh?: boolean
  readonly unknown?: boolean
}

export interface TaskFocusSummary {
  readonly total: number
  readonly activeStep?: number
  readonly completed: number
  readonly skipped: number
  readonly pending: number
}

export interface TaskFocusStep {
  readonly label: string
  readonly profile?: string
  readonly abilities?: readonly string[]
  readonly resolvedAbilities: readonly string[]
  readonly status: FocusStepStatus
  readonly evidence?: string
  readonly skipReason?: string
  readonly updatedAt?: string
}

export interface TaskVerificationSummary {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly pending: number
}

export interface TaskVerificationItem {
  readonly revision?: string
  readonly check: string
  readonly status: VerificationStatus
  readonly comment?: string
  readonly updatedAt?: string
}

export interface TaskNote {
  readonly at: string
  readonly kind?: TaskNoteKind
  readonly text: string
  readonly count?: number
  readonly lastRepeatAt?: string
}

export interface RequirementRefs {
  readonly project: string
  readonly prqs?: readonly string[]
  readonly ucs?: readonly string[]
  readonly srqs?: readonly string[]
}

export interface SupersededAttempt {
  readonly commit: string
  readonly replacedBy: string
  readonly reason: string
  readonly session: string
  readonly at: string
}

export interface TaskVersion {
  readonly at: string
  readonly session?: string
  readonly title: string
  readonly status: TaskStatus
  readonly body: string
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly blockedBy: readonly string[]
}

export interface TaskOverviewItem {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
  readonly project: string
  readonly chain?: string
  readonly tags: readonly string[]
  readonly blockedBy: readonly string[]
  readonly unresolvedBlockersCount: number
  readonly blocksCount: number
  readonly claim?: TaskClaim
  readonly claimActive: boolean
  readonly batch?: TaskBatchSummary
  readonly delivery?: TaskDelivery
  readonly taskFocusSummary?: TaskFocusSummary
  readonly verificationSummary: TaskVerificationSummary
  readonly notesCount: number
  readonly latestNote?: TaskNote
  readonly commitsCount: number
  readonly requirementsCount: number
  readonly requirementIds?: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt?: string
  readonly resolution?: string
  readonly isReady: boolean
  readonly isAuditPlan: boolean
}

export interface TaskFacetCount {
  readonly name: string
  readonly count: number
}

export interface TaskOverviewCounts {
  readonly total: number
  readonly active: number
  readonly terminal: number
  readonly byStatus: Readonly<Record<TaskStatus, number>>
  readonly ready: number
  readonly claimed: number
  readonly blocked: number
  readonly batch: number
  readonly auditPlansHidden: number
  readonly auditPlansTotal: number
}

export type SiblingCockpits = Readonly<Record<string, string | undefined>>

export interface AvailableCockpit {
  readonly tool: string
  readonly label: string
  readonly url: string
}

export interface TaskOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly includeAuditPlans: boolean
  readonly cockpits?: SiblingCockpits
  readonly launcher?: LauncherInfo
  readonly backend?: BackendTopologyStatus
  readonly counts: TaskOverviewCounts
  readonly projects: readonly TaskFacetCount[]
  readonly chains: readonly TaskFacetCount[]
  readonly tags: readonly TaskFacetCount[]
  readonly models: readonly TaskFacetCount[]
  readonly totalMatching: number
  readonly tasks: readonly TaskOverviewItem[]
}

export interface TaskDetail {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
  readonly project: string
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly blockedBy: readonly string[]
  readonly claim?: TaskClaim
  readonly claimActive: boolean
  readonly batch?: TaskBatchDetail
  readonly batchReadyNow?: boolean
  readonly delivery?: TaskDelivery
  readonly taskFocus?: readonly TaskFocusStep[]
  readonly taskFocusSummary?: TaskFocusSummary
  readonly verification: readonly TaskVerificationItem[]
  readonly verificationSummary: TaskVerificationSummary
  readonly notes: readonly TaskNote[]
  readonly versions?: readonly TaskVersion[]
  readonly supersededAttempts?: readonly SupersededAttempt[]
  readonly requirements?: readonly RequirementRefs[]
  readonly worktree?: string
  readonly branch?: string
  readonly commits: readonly string[]
  readonly requestIds: readonly string[]
  readonly body: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt?: string
  readonly resolution?: string
  readonly isReady: boolean
  readonly predecessors: readonly TaskRef[]
  readonly unresolvedBlockers: readonly TaskRef[]
  readonly blocks: readonly TaskRef[]
}

export interface TaskDetailResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly cockpits?: SiblingCockpits
  readonly launcher?: LauncherInfo
  readonly task: TaskDetail
}

export interface TaskStatusTransition {
  readonly taskId: string
  readonly shortId: string
  readonly title: string
  readonly project: string
  readonly from: TaskStatus
  readonly to: TaskStatus
  readonly at: string
  readonly session?: string
  readonly inferred: boolean
}

export interface StatusFlowCount {
  readonly from: TaskStatus
  readonly to: TaskStatus
  readonly count: number
}

export interface DailyActivityBucket {
  readonly date: string
  readonly created: number
  readonly resolved: number
  readonly closedOther: number
  readonly blocked: number
  readonly unblocked: number
  readonly transitions: number
}

export interface TaskChurnItem {
  readonly taskId: string
  readonly shortId: string
  readonly title: string
  readonly project: string
  readonly status: TaskStatus
  readonly transitions: number
  readonly blockCount: number
  readonly releaseCount: number
  readonly lastChangeAt: string
}

export interface CycleTimeStats {
  readonly sampleCount: number
  readonly medianHours: number | null
  readonly avgHours: number | null
  readonly p90Hours: number | null
}

export interface BlockFlowStats {
  readonly currentlyBlocked: number
  readonly tasksEverBlocked: number
  readonly totalBlockTransitions: number
  readonly unblockedCount: number
  readonly releasedToOpenCount: number
  readonly reopenedFromClosedCount: number
}

export interface TaskAnalyticsResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly days: number | "all"
  readonly includeAuditPlans: boolean
  readonly tasksAnalyzed: number
  readonly totalTransitions: number
  readonly recordedTransitions: number
  readonly inferredTransitions: number
  readonly flows: readonly StatusFlowCount[]
  readonly daily: readonly DailyActivityBucket[]
  readonly churn: readonly TaskChurnItem[]
  readonly cycleTime: CycleTimeStats
  readonly blockStats: BlockFlowStats
  readonly recentTransitions: readonly TaskStatusTransition[]
}
