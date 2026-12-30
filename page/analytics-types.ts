/** Browser-side DTO types matching `GET /api/analytics`. */
import type { TaskStatus } from "./types.js"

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
