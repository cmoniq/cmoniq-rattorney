import type { ReservationTelemetryOrigin } from "./reservation-telemetry.js"
import type { EffectiveTaskStatus, TaskHoldReason } from "./task-classification.js"
import type { TaskDelivery } from "./task-delivery.js"
import type { TaskHandoff, TaskHandoffActor } from "./task-handoff.js"
import type { TaskLink } from "./task-links.js"
import type { TaskWakeUp } from "./task-wakeup.js"
import type { WorkerStatusView } from "./worker-status.js"
import type {
  IncidentSeverity,
  IncidentStatus,
  RequirementRefs,
  TaskBatch,
  TaskClaim,
  TaskFocusStep,
  TaskNote,
  TaskReservation,
  TaskResolution,
  TaskStatus,
  TaskVerificationItem,
  TaskVeto,
} from "./work-model.js"
import type { TaskFilter } from "../store/types.js"

/**
 * DTO interfaces for supervision read views served under `/supervise/*` (`SRQ-RAT-200`).
 */

export interface SuperviseTaskView {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly body: string
  readonly status: TaskStatus
  readonly effectiveStatus?: EffectiveTaskStatus
  readonly holdReasons?: readonly TaskHoldReason[]
  readonly isReady?: boolean
  readonly project: string
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly blockedBy: readonly string[]
  readonly conflictsWith?: readonly string[]
  readonly verification: readonly TaskVerificationItem[]
  readonly notes: readonly TaskNote[]
  readonly reservation?: TaskReservation
  readonly claim?: TaskClaim
  readonly batch?: TaskBatch
  readonly delivery?: TaskDelivery
  readonly taskFocus?: readonly TaskFocusStep[]
  readonly wakeUp?: TaskWakeUp
  readonly handoff?: TaskHandoff
  readonly links?: readonly TaskLink[]
  readonly requirements?: readonly RequirementRefs[]
  readonly commits: readonly string[]
  readonly veto: TaskVeto | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt?: string
  readonly resolution?: TaskResolution
}

export interface SuperviseIncidentView {
  readonly id: string
  readonly title: string
  readonly severity: IncidentSeverity
  readonly status: IncidentStatus
  readonly project: string
  readonly tags?: readonly string[]
  readonly requirements?: readonly RequirementRefs[]
  readonly evidence?: string
  readonly rootCause?: string
  readonly remediationTaskIds: readonly string[]
  readonly commits: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly resolvedAt?: string
}

export interface SuperviseActiveClaim {
  readonly taskId: string
  readonly shortId: string
  readonly title: string
  readonly sessionId: string
  readonly branch?: string
  readonly claimedAt: string
  readonly leaseExpiresAt: string
  readonly attempt: number
}

export interface SuperviseActiveSession {
  readonly session: string
  readonly branch?: string
  readonly receivedAt: string
  readonly openRequestCount: number
}

export interface SuperviseActiveProject {
  readonly project: string
  readonly activeClaims: readonly SuperviseActiveClaim[]
  readonly activeSessions: readonly SuperviseActiveSession[]
}

export interface SuperviseTasksView {
  readonly generatedAt: string
  readonly tasks: readonly SuperviseTaskView[]
}

export interface SuperviseWorkersView {
  readonly generatedAt: string
  readonly workers: readonly WorkerStatusView[]
}

export interface SuperviseIncidentsView {
  readonly generatedAt: string
  readonly incidents: readonly SuperviseIncidentView[]
}

export interface SuperviseActiveProjectsView {
  readonly generatedAt: string
  readonly projects: readonly SuperviseActiveProject[]
  /** Sessions at work whose open requests name no project - a reader must not take their silence for an idle project. */
  readonly unassignedSessions: readonly SuperviseActiveSession[]
}

export interface SuperviseOverview {
  readonly generatedAt: string
  readonly tasks: readonly SuperviseTaskView[]
  readonly incidents: readonly SuperviseIncidentView[]
  readonly activeProjects: readonly SuperviseActiveProject[]
  readonly unassignedSessions: readonly SuperviseActiveSession[]
}

export type SuperviseTaskLookup =
  | { readonly ok: true; readonly generatedAt: string; readonly task: SuperviseTaskView }
  | { readonly ok: false; readonly kind: "not-found" | "ambiguous"; readonly detail: string }

/** The filter of a supervision task listing. */
export interface SuperviseTaskFilter extends TaskFilter {
  readonly readyOnly?: boolean
  /** Optional derived execution bucket filter (`blocked`, `ongoing`, `open`, `waiting`, `backlog`, `closed`). */
  readonly effectiveStatuses?: readonly EffectiveTaskStatus[]
  /** Optional structured handoff target actor filter (`agent` or `human`). */
  readonly handoffTo?: TaskHandoffActor
  /** Optional structured handoff target host filter (ready listings keep unset or matching host). */
  readonly host?: string
  /** Optional caller session id for session-aware reservation eligibility (`SRQ-RAT-220`). */
  readonly sessionId?: string
  /** Caller surface for structured reservation telemetry. */
  readonly origin?: ReservationTelemetryOrigin
  /** Only tasks updated at or after this moment (epoch milliseconds). */
  readonly updatedSinceMs?: number
  readonly now?: Date
}
