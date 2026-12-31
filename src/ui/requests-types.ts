import type { Ambiguity, RequirementRefs } from "../core/model.js"
import type { NoReplyDefault } from "../core/no-reply-default.js"
import type {
  RequestStaleSignal,
  RequestTriageInfo,
  RequestTriageLinkedTask,
  RequestTriageProcessState,
  RequestTriageWorktreeInfo,
} from "../core/request-triage.js"
import type { MessageState } from "../core/states.js"
import type { LocalSessionControlSummary } from "./live-session-control.js"

/** Live operational phase of an in-flight request in the UI pipeline. */
export type LiveRequestPhase =
  | "reading"
  | "working"
  | "question"
  | "blocked"
  | "unvalidated"
  | "judgement-needed"
  | "validated"

/** One recorded request hold (`SRQ-RAT-226`) projected for the operations cockpit UI. */
export interface LiveRequestHold {
  readonly operation: string
  readonly state: "open" | "lifted"
  readonly createdAt: string
  readonly answer?: string
  readonly liftedAt?: string
}

/** Read-only triage correlation projected onto a live request item (`SRQ-RAT-212`, `SRQ-RAT-218`). */
export interface LiveRequestTriageSummary {
  readonly processState: RequestTriageProcessState
  readonly worktree: RequestTriageWorktreeInfo
  readonly linkedTask?: RequestTriageLinkedTask
  readonly lastActivityAt: string
  readonly idleMs: number
  readonly continuedByCount: number
}

/** One active/in-flight request rendered in the Live Requests visualization. */
export interface LiveRequestItem {
  readonly id: string
  readonly messageId: string
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly title: string
  readonly requestedAction?: string
  readonly expectedResult?: string
  readonly higherGoal?: string
  readonly promptPreview: string
  readonly phase: LiveRequestPhase
  readonly messageState: MessageState
  readonly needsAttention: boolean
  readonly awaitingQuestions: readonly string[]
  readonly blockedPaths?: readonly string[]
  readonly holds?: readonly LiveRequestHold[]
  readonly ambiguity?: Ambiguity
  readonly validation?: {
    readonly verdict: "completed" | "judgement needed"
    readonly evidence?: string
  }
  readonly taskId?: string
  readonly taskShortId?: string
  readonly incidentId?: string
  readonly tags: readonly string[]
  readonly continues?: string
  readonly requirements: readonly RequirementRefs[]
  readonly pathsCount: number
  readonly paths: readonly string[]
  readonly receivedAt: string
  readonly updatedAt: string
  readonly localControl?: LocalSessionControlSummary
  readonly staleSignals?: readonly RequestStaleSignal[]
  readonly triage?: LiveRequestTriageSummary
  readonly noReplyDefault?: NoReplyDefault
}

/** One active agent session grouping its current in-flight requests. */
export interface LiveSessionGroup {
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly messageId: string
  readonly messageState: MessageState
  readonly promptPreview: string
  readonly pathsCount: number
  readonly paths: readonly string[]
  readonly updatedAt: string
  readonly receivedAt: string
  readonly needsAttentionCount: number
  readonly workingCount: number
  readonly requests: readonly LiveRequestItem[]
  readonly localControl?: LocalSessionControlSummary
  readonly staleSignals?: readonly RequestStaleSignal[]
  readonly noReplyDefault?: NoReplyDefault
}

/** Phase-level pipeline counts for the live visualization header. */
export interface LiveRequestsCounts {
  readonly sessions: number
  readonly total: number
  readonly needsAttention: number
  readonly staleNeedsAttention?: number
  readonly byPhase: Readonly<Record<LiveRequestPhase, number>>
}

/** Stale signals indicating a dead or unanswerable session folded out of active `Overview` attention (`SRQ-RAT-212`, `SRQ-RAT-218`). */
export const DEAD_SESSION_STALE_SIGNALS: ReadonlySet<RequestStaleSignal> = new Set([
  "process-not-running",
  "linked-task-closed",
  "linked-task-reclaimed",
  "worktree-missing",
])

/** Whether a live request's stale signals classify it into the collapsed `Stale / not running` Overview fold. */
export function hasDeadSessionStaleSignal(signals: readonly RequestStaleSignal[] | undefined): boolean {
  return Boolean(signals?.some((sig) => DEAD_SESSION_STALE_SIGNALS.has(sig)))
}

/** Full JSON payload answered by `GET /api/requests` and pushed on `GET /api/requests/stream`. */
export interface LiveRequestsResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly digest: string
  readonly counts: LiveRequestsCounts
  readonly sessions: readonly LiveSessionGroup[]
  readonly requests: readonly LiveRequestItem[]
}

/** Optional tag lookup tables used to inherit tags from linked tasks and incidents. */
export interface LiveRequestTagLookup {
  readonly taskTags?: ReadonlyMap<string, readonly string[]>
  readonly incidentTags?: ReadonlyMap<string, readonly string[]>
}

/** Convert a full `RequestTriageInfo` into the compact UI projection (`SRQ-RAT-212`). */
export function toLiveRequestTriageSummary(info: RequestTriageInfo | undefined): LiveRequestTriageSummary | undefined {
  if (!info) return undefined
  return {
    processState: info.processState,
    worktree: info.worktree,
    ...(info.linkedTask ? { linkedTask: info.linkedTask } : {}),
    lastActivityAt: info.lastActivityAt,
    idleMs: info.idleMs,
    continuedByCount: info.continuedBy.length,
  }
}
