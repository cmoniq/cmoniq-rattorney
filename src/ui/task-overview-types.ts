import type { EffectiveTaskStatus, TaskHoldReason } from "../core/task-classification.js"
import type { TaskDelivery } from "../core/task-delivery.js"
import type { TaskHandoff, TaskHandoffActor } from "../core/task-handoff.js"
import type { TaskLink } from "../core/task-links.js"
import type { TaskWakeUp } from "../core/task-wakeup.js"
import type { Task, TaskNote, TaskResolution, TaskStatus, TaskVeto } from "../core/work-model.js"
import type {
  TaskBatchSummary,
  TaskClaimSummary,
  TaskFocusSummary,
  TaskVerificationSummary,
} from "../core/work-summary.js"

/** Query filters supported by the read-only task overview API. */
export interface TaskOverviewFilter {
  readonly project?: string
  readonly statuses?: readonly TaskStatus[]
  readonly effectiveStatuses?: readonly EffectiveTaskStatus[]
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly model?: string
  readonly handoffTo?: TaskHandoffActor
  readonly host?: string
  readonly query?: string
  readonly activeOnly?: boolean
  readonly readyOnly?: boolean
  readonly batchOnly?: boolean
  readonly includeAuditPlans?: boolean
}

/** Compact reference to a related predecessor or dependent task. */
export interface TaskRef {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly status: TaskStatus
  readonly effectiveStatus?: EffectiveTaskStatus
  readonly resolution?: TaskResolution
  readonly verificationSummary?: TaskVerificationSummary
  readonly claimActive?: boolean
}

/** Task row returned by `GET /api/tasks` for both Table and Status Board views. */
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
  readonly claim?: TaskClaimSummary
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
  readonly resolution?: TaskResolution
  readonly isReady: boolean
  readonly isAuditPlan: boolean
}

/** Name + task count for a project or chain facet. */
export interface TaskFacetCount {
  readonly name: string
  readonly count: number
}

/** Aggregate counts across the visible task scope (excluding audit-plans unless requested). */
export interface TaskOverviewCounts {
  readonly total: number
  readonly active: number
  readonly terminal: number
  readonly byStatus: Readonly<Record<TaskStatus, number>>
  readonly byEffectiveStatus: Readonly<Record<EffectiveTaskStatus, number>>
  readonly ready: number
  readonly claimed: number
  readonly blocked: number
  readonly humanHandoff: number
  readonly agentHandoff: number
  readonly handoffScheduled: number
  readonly waiting: number
  readonly staleLease: number
  readonly vetoed: number
  readonly batch: number
  readonly auditPlansHidden: number
  readonly auditPlansTotal: number
}

/** Full JSON payload answered by `GET /api/tasks`. */
export interface TaskOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly includeAuditPlans: boolean
  readonly localHost?: string
  readonly counts: TaskOverviewCounts
  readonly projects: readonly TaskFacetCount[]
  readonly chains: readonly TaskFacetCount[]
  readonly tags: readonly TaskFacetCount[]
  readonly models: readonly TaskFacetCount[]
  readonly hosts: readonly TaskFacetCount[]
  readonly totalMatching: number
  readonly tasks: readonly TaskOverviewItem[]
}

/** Enriched full task record answered by `GET /api/tasks/:id`. */
export interface TaskDetail extends Task {
  readonly shortId: string
  readonly effectiveStatus: EffectiveTaskStatus
  readonly holdReasons: readonly TaskHoldReason[]
  readonly deadlockedBlockersCount: number
  readonly blockedPredecessorsCount: number
  readonly isReady: boolean
  readonly claimActive: boolean
  readonly leaseExpired: boolean
  readonly batchReadyNow?: boolean
  readonly predecessors: readonly TaskRef[]
  readonly unresolvedBlockers: readonly TaskRef[]
  readonly blocks: readonly TaskRef[]
  readonly verificationSummary: TaskVerificationSummary
  readonly taskFocusSummary?: TaskFocusSummary
}

/** Full JSON payload answered by `GET /api/tasks/:id`. */
export interface TaskDetailResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly localHost?: string
  readonly task: TaskDetail
}
