/** Browser-side DTO types matching `GET /api/tasks` and `GET /api/tasks/:id`. */
import type { LauncherInfo } from "./launch-types.js"
import type { BackendTopologyStatus } from "./render-backend.js"
export type {
  LaunchDispatcherInfo, LaunchEffort, LaunchIdeCapabilities, LaunchIdeDetailedInfo, LaunchIdeId,
  LaunchIdeInfo, LaunchMode, LaunchModelOption, LaunchOptionsResponse, LaunchQuotaExclusion,
  LaunchQuotaRecommendation, LaunchQuotapusSummary, LaunchTaskResponse, LaunchTaskWarning,
  LaunchTaskWarningKind, LauncherInfo, QueuedLaunchTask,
} from "./launch-types.js"

export type TaskStatus = "backlog" | "open" | "ongoing" | "blocked" | "resolved" | "dropped" | "declined" | "superseded"
export type EffectiveTaskStatus = "blocked" | "ongoing" | "open" | "waiting" | "backlog" | "closed"
export type TaskHoldReason =
  | "manual-block" | "deadlocked-predecessor" | "blocked-predecessor" | "vetoed"
  | "predecessors" | "quota-window" | "stale-lease" | "wake-up"
  | "handoff-wait" | "human-handoff" | "conflicting-task"

export type TaskHandoffActor = "agent" | "human"

export interface TaskHandoff {
  readonly to: TaskHandoffActor
  readonly summary: string
  readonly host?: string
  readonly after?: string
  readonly at: string
  readonly fromSession?: string
}

import type { TaskLink } from "./worker-link-types.js"
export type {
  TaskLink,
  TaskLinkKind,
  TaskLinkState,
  WorkerAttribute,
  WorkerState,
  WorkerStatusView,
  WorkersOverviewResponse,
} from "./worker-link-types.js"

export interface TaskVeto {
  readonly at: string
  readonly reason?: string
  readonly by?: string
}

export interface TaskWakeCue {
  readonly paths?: readonly string[]
  readonly commands?: readonly string[]
  readonly keywords?: readonly string[]
  readonly projects?: readonly string[]
}

export interface TaskWakeUp {
  readonly after?: string
  readonly cue?: TaskWakeCue
  readonly snoozedUntil?: string
}

export type VerificationStatus = "pending" | "passed" | "failed" | "skipped"
export type FocusStepStatus = "pending" | "active" | "completed" | "skipped"
export type TaskNoteKind = "handoff" | "problem" | "info" | "decision"
export type ViewMode = "overview" | "requests" | "tickets" | "chains" | "board" | "planned" | "closed" | "changes" | "table" | "incidents" | "memories"
export type WorkspaceId = "overview" | "requests" | "tasks" | "delivery" | "incidents" | "memories"
export type SortMode = "status" | "updated" | "created" | "project" | "title"
export type GroupByMode = "" | "project" | "tag"
export type UpdatedWindow = "" | "24h" | "7d" | "30d"
export type BatchFilterMode = "" | "batch" | "manual"
export type ClaimFilterMode = "" | "claimed" | "unclaimed"
export type HandoffFilterMode = "" | "any" | "human" | "agent"
export type AnalyticsWindow = "14" | "30" | "all"
export type ChainFilterMode = "active" | "feature" | "special" | "blocked" | "completed" | "all"

export interface TaskRef {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
  readonly effectiveStatus?: EffectiveTaskStatus
  readonly resolution?: string
  readonly verificationSummary?: TaskVerificationSummary
  readonly claimActive?: boolean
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
  readonly handoff?: TaskHandoff
}

export interface TaskOverviewItem {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
  readonly effectiveStatus: EffectiveTaskStatus
  readonly holdReasons: readonly TaskHoldReason[]
  readonly project: string
  readonly chain?: string
  readonly tags: readonly string[]
  readonly blockedBy: readonly string[]
  readonly predecessors?: readonly TaskRef[]
  readonly unresolvedBlockersCount: number
  readonly deadlockedBlockersCount: number
  readonly blockedPredecessorsCount: number
  readonly blocksCount: number
  readonly claim?: TaskClaim
  readonly claimActive: boolean
  readonly leaseExpired: boolean
  readonly veto?: TaskVeto
  readonly batch?: TaskBatchSummary
  readonly delivery?: TaskDelivery
  readonly taskFocusSummary?: TaskFocusSummary
  readonly wakeUp?: TaskWakeUp
  readonly handoff?: TaskHandoff
  readonly links?: readonly TaskLink[]
  readonly verificationSummary: TaskVerificationSummary
  readonly pendingChecks?: readonly string[]
  readonly failedChecks?: readonly string[]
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
  readonly byEffectiveStatus: Readonly<Record<EffectiveTaskStatus, number>>
  readonly ready: number
  readonly claimed: number
  readonly blocked: number
  readonly humanHandoff?: number
  readonly agentHandoff?: number
  readonly handoffScheduled?: number
  readonly waiting: number
  readonly staleLease: number
  readonly vetoed: number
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
  readonly localHost?: string
  readonly cockpits?: SiblingCockpits
  readonly launcher?: LauncherInfo
  readonly backend?: BackendTopologyStatus
  readonly counts: TaskOverviewCounts
  readonly projects: readonly TaskFacetCount[]
  readonly chains: readonly TaskFacetCount[]
  readonly tags: readonly TaskFacetCount[]
  readonly models: readonly TaskFacetCount[]
  readonly hosts?: readonly TaskFacetCount[]
  readonly totalMatching: number
  readonly tasks: readonly TaskOverviewItem[]
}

export interface TaskDetail {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
  readonly effectiveStatus: EffectiveTaskStatus
  readonly holdReasons: readonly TaskHoldReason[]
  readonly deadlockedBlockersCount: number
  readonly blockedPredecessorsCount: number
  readonly project: string
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly blockedBy: readonly string[]
  readonly claim?: TaskClaim
  readonly claimActive: boolean
  readonly leaseExpired: boolean
  readonly veto?: TaskVeto
  readonly batch?: TaskBatchDetail
  readonly batchReadyNow?: boolean
  readonly delivery?: TaskDelivery
  readonly taskFocus?: readonly TaskFocusStep[]
  readonly taskFocusSummary?: TaskFocusSummary
  readonly wakeUp?: TaskWakeUp
  readonly handoff?: TaskHandoff
  readonly links?: readonly TaskLink[]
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
  readonly localHost?: string
  readonly cockpits?: SiblingCockpits
  readonly launcher?: LauncherInfo
  readonly task: TaskDetail
}

export type {
  BlockFlowStats,
  CycleTimeStats,
  DailyActivityBucket,
  StatusFlowCount,
  TaskAnalyticsResponse,
  TaskChurnItem,
  TaskStatusTransition,
} from "./analytics-types.js"
