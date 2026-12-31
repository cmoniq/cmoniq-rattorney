export type TaskLinkKind = "pr" | "review" | "ci" | "doc" | "other"
export type TaskLinkState = "open" | "pending" | "approved" | "merged" | "closed" | "failed"

export interface TaskLink {
  readonly key: string
  readonly kind: TaskLinkKind
  readonly label: string
  readonly url: string
  readonly state?: TaskLinkState
  readonly updatedAt: string
}

export type WorkerState = "running" | "idle" | "paused" | "degraded"

export interface WorkerAttribute {
  readonly label: string
  readonly value: string
}

export interface WorkerStatusView {
  readonly id: string
  readonly label: string
  readonly host?: string
  readonly state: WorkerState
  readonly activeTaskId?: string
  readonly activeTaskShortId?: string
  readonly activeTaskTitle?: string
  readonly summary?: string
  readonly attributes?: readonly WorkerAttribute[]
  readonly url?: string
  readonly staleAfterSeconds?: number
  readonly effectiveStaleAfterSeconds: number
  readonly heartbeatAt: string
  readonly ageSeconds: number
  readonly stale: boolean
}

export interface WorkersOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly workers: readonly WorkerStatusView[]
}
