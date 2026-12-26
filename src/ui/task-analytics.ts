import { deriveShortTaskId } from "../core/task-short-id.js"
import { isTerminalStatus, type Task, type TaskStatus } from "../core/work-model.js"
import { AUDIT_PLANS_CHAIN } from "./task-overview-model.js"

const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR
const DEFAULT_ANALYTICS_DAYS = 14
const MAX_RECENT_TRANSITIONS = 60
const MAX_CHURN_TASKS = 15
const MAX_ALL_DAILY_BUCKETS = 60
const CLOSED_OTHER_STATUSES = new Set<TaskStatus>(["declined", "dropped", "superseded"])

/** Query filters supported by `GET /api/analytics`. */
export interface TaskAnalyticsFilter {
  readonly project?: string
  readonly chain?: string
  readonly includeAuditPlans?: boolean
  readonly days?: number | "all"
}

/** One observed (or legacy-inferred) status change on a task. */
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

/** Count of status transitions along a single `from -> to` edge. */
export interface StatusFlowCount {
  readonly from: TaskStatus
  readonly to: TaskStatus
  readonly count: number
}

/** Daily UTC counts of creations and status changes. */
export interface DailyActivityBucket {
  readonly date: string
  readonly created: number
  readonly resolved: number
  readonly closedOther: number
  readonly blocked: number
  readonly unblocked: number
  readonly transitions: number
}

/** High-churn task summary ranked by status transition volume. */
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

/** Resolution cycle-time statistics (`createdAt` -> `closedAt`) in hours. */
export interface CycleTimeStats {
  readonly sampleCount: number
  readonly medianHours: number | null
  readonly avgHours: number | null
  readonly p90Hours: number | null
}

/** Flow diagnostics covering blocks, recoveries, releases, and reopenings. */
export interface BlockFlowStats {
  readonly currentlyBlocked: number
  readonly tasksEverBlocked: number
  readonly totalBlockTransitions: number
  readonly unblockedCount: number
  readonly releasedToOpenCount: number
  readonly reopenedFromClosedCount: number
}

/** Full JSON payload answered by `GET /api/analytics`. */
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

function roundHours(value: number): number {
  return Math.round(value * 10) / 10
}

function utcDateKey(iso: string): string | undefined {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return undefined
  return new Date(parsed).toISOString().slice(0, 10)
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]!
}

function makeTransition(
  task: Task,
  shortId: string,
  from: TaskStatus,
  to: TaskStatus,
  at: string,
  inferred: boolean,
  session?: string,
): TaskStatusTransition {
  return {
    taskId: task.id,
    shortId,
    title: task.title,
    project: task.project,
    from,
    to,
    at,
    ...(session ? { session } : {}),
    inferred,
  }
}

/**
 * Extract status transitions for one task from its append-only `versions[]` history.
 * For legacy tasks written before version history existed, infers the terminal/claim transition
 * transparently (`inferred: true`) so closed tasks remain represented in status-change analysis.
 */
export function extractTaskStatusTransitions(task: Task): TaskStatusTransition[] {
  const shortId = deriveShortTaskId(task.id)
  const versions = task.versions ?? []
  const out: TaskStatusTransition[] = []

  if (versions.length > 0) {
    for (let i = 0; i < versions.length; i += 1) {
      const current = versions[i]!
      const nextStatus: TaskStatus = i + 1 < versions.length ? versions[i + 1]!.status : task.status
      if (current.status === nextStatus) continue
      out.push(makeTransition(task, shortId, current.status, nextStatus, current.at, false, current.session))
    }
    return out
  }

  if (isTerminalStatus(task.status)) {
    const closedStamp = task.closedAt ?? task.updatedAt
    const claimedAt = task.claim?.claimedAt
    if (claimedAt && claimedAt <= closedStamp) {
      out.push(makeTransition(task, shortId, "open", "ongoing", claimedAt, true, task.claim?.sessionId))
      out.push(makeTransition(task, shortId, "ongoing", task.status, closedStamp, true, task.claim?.sessionId))
    } else {
      out.push(makeTransition(task, shortId, "open", task.status, closedStamp, true))
    }
    return out
  }

  if (task.status === "ongoing" && task.claim?.claimedAt) {
    out.push(makeTransition(task, shortId, "open", "ongoing", task.claim.claimedAt, true, task.claim.sessionId))
  }
  return out
}

function buildDailyBuckets(
  scopedTasks: readonly Task[],
  transitions: readonly TaskStatusTransition[],
  days: number | "all",
  cutoffMs: number | null,
  nowMs: number,
): DailyActivityBucket[] {
  const byDate = new Map<string, DailyActivityBucket>()
  const ensure = (date: string): DailyActivityBucket => {
    let bucket = byDate.get(date)
    if (!bucket) {
      bucket = { date, created: 0, resolved: 0, closedOther: 0, blocked: 0, unblocked: 0, transitions: 0 }
      byDate.set(date, bucket)
    }
    return bucket
  }

  if (typeof days === "number") {
    const endUtcMidnight = Date.UTC(
      new Date(nowMs).getUTCFullYear(),
      new Date(nowMs).getUTCMonth(),
      new Date(nowMs).getUTCDate(),
    )
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const date = new Date(endUtcMidnight - offset * MS_PER_DAY).toISOString().slice(0, 10)
      ensure(date)
    }
  }

  for (const task of scopedTasks) {
    const createdMs = Date.parse(task.createdAt)
    if (Number.isNaN(createdMs)) continue
    if (cutoffMs !== null && createdMs < cutoffMs) continue
    const key = utcDateKey(task.createdAt)
    if (!key) continue
    const bucket = byDate.get(key) ?? (days === "all" ? ensure(key) : undefined)
    if (!bucket) continue
    byDate.set(key, { ...bucket, created: bucket.created + 1 })
  }

  for (const tr of transitions) {
    const key = utcDateKey(tr.at)
    if (!key) continue
    const bucket = byDate.get(key) ?? (days === "all" ? ensure(key) : undefined)
    if (!bucket) continue
    byDate.set(key, {
      ...bucket,
      resolved: bucket.resolved + (tr.to === "resolved" ? 1 : 0),
      closedOther: bucket.closedOther + (CLOSED_OTHER_STATUSES.has(tr.to) ? 1 : 0),
      blocked: bucket.blocked + (tr.to === "blocked" ? 1 : 0),
      unblocked: bucket.unblocked + (tr.from === "blocked" && tr.to !== "blocked" ? 1 : 0),
      transitions: bucket.transitions + 1,
    })
  }

  const ordered = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
  if (days === "all" && ordered.length > MAX_ALL_DAILY_BUCKETS) {
    return ordered.slice(ordered.length - MAX_ALL_DAILY_BUCKETS)
  }
  return ordered
}

function computeCycleTime(scopedTasks: readonly Task[], cutoffMs: number | null): CycleTimeStats {
  const durations: number[] = []
  for (const task of scopedTasks) {
    if (task.status !== "resolved" || !task.closedAt) continue
    const createdMs = Date.parse(task.createdAt)
    const closedMs = Date.parse(task.closedAt)
    if (Number.isNaN(createdMs) || Number.isNaN(closedMs) || closedMs < createdMs) continue
    if (cutoffMs !== null && closedMs < cutoffMs) continue
    durations.push((closedMs - createdMs) / MS_PER_HOUR)
  }
  if (durations.length === 0) {
    return { sampleCount: 0, medianHours: null, avgHours: null, p90Hours: null }
  }
  durations.sort((a, b) => a - b)
  const mid = Math.floor(durations.length / 2)
  const median =
    durations.length % 2 === 1 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2
  const avg = durations.reduce((sum, value) => sum + value, 0) / durations.length
  return {
    sampleCount: durations.length,
    medianHours: roundHours(median),
    avgHours: roundHours(avg),
    p90Hours: roundHours(percentile(durations, 0.9)),
  }
}

/** Build the read-only status-change analytics payload from stored tasks. */
export function buildTaskAnalytics(
  allTasks: readonly Task[],
  filter: TaskAnalyticsFilter = {},
  nowMs: number = Date.now(),
): TaskAnalyticsResponse {
  const includeAuditPlans = filter.includeAuditPlans === true || filter.chain === AUDIT_PLANS_CHAIN
  const days = filter.days ?? DEFAULT_ANALYTICS_DAYS
  const cutoffMs = typeof days === "number" ? nowMs - days * MS_PER_DAY : null

  const scopedTasks = allTasks.filter((task) => {
    if (!includeAuditPlans && task.chain === AUDIT_PLANS_CHAIN) return false
    if (filter.project && task.project !== filter.project) return false
    if (filter.chain && task.chain !== filter.chain) return false
    return true
  })

  const windowTransitions: TaskStatusTransition[] = []
  const flowCounts = new Map<string, StatusFlowCount>()
  const churnByTask = new Map<string, TaskChurnItem>()
  const blockedTaskIds = new Set<string>()
  let recordedTransitions = 0
  let inferredTransitions = 0
  let currentlyBlocked = 0
  let totalBlockTransitions = 0
  let unblockedCount = 0
  let releasedToOpenCount = 0
  let reopenedFromClosedCount = 0

  for (const task of scopedTasks) {
    if (task.status === "blocked") {
      currentlyBlocked += 1
      blockedTaskIds.add(task.id)
    }
    const transitions = extractTaskStatusTransitions(task).filter((tr) => {
      if (cutoffMs === null) return true
      const ms = Date.parse(tr.at)
      return !Number.isNaN(ms) && ms >= cutoffMs
    })
    if (transitions.length === 0) continue

    let taskBlocks = 0
    let taskReleases = 0
    let lastChangeAt = ""
    for (const tr of transitions) {
      windowTransitions.push(tr)
      if (tr.inferred) inferredTransitions += 1
      else recordedTransitions += 1

      const flowKey = `${tr.from}->${tr.to}`
      const existing = flowCounts.get(flowKey)
      flowCounts.set(flowKey, { from: tr.from, to: tr.to, count: (existing?.count ?? 0) + 1 })

      if (tr.to === "blocked") {
        totalBlockTransitions += 1
        taskBlocks += 1
        blockedTaskIds.add(task.id)
      }
      if (tr.from === "blocked" && tr.to !== "blocked") unblockedCount += 1
      if (tr.from === "ongoing" && tr.to === "open") {
        releasedToOpenCount += 1
        taskReleases += 1
      }
      if (isTerminalStatus(tr.from) && !isTerminalStatus(tr.to)) reopenedFromClosedCount += 1
      if (tr.at > lastChangeAt) lastChangeAt = tr.at
    }

    churnByTask.set(task.id, {
      taskId: task.id,
      shortId: deriveShortTaskId(task.id),
      title: task.title,
      project: task.project,
      status: task.status,
      transitions: transitions.length,
      blockCount: taskBlocks,
      releaseCount: taskReleases,
      lastChangeAt,
    })
  }

  const flows = [...flowCounts.values()].sort(
    (a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  )

  const multiChurn = [...churnByTask.values()].filter((item) => item.transitions >= 2)
  const churnSource = multiChurn.length > 0 ? multiChurn : [...churnByTask.values()]
  const churn = churnSource
    .sort(
      (a, b) =>
        b.transitions - a.transitions ||
        b.blockCount - a.blockCount ||
        b.lastChangeAt.localeCompare(a.lastChangeAt),
    )
    .slice(0, MAX_CHURN_TASKS)

  const recentTransitions = [...windowTransitions]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, MAX_RECENT_TRANSITIONS)

  const daily = buildDailyBuckets(scopedTasks, windowTransitions, days, cutoffMs, nowMs)
  const cycleTime = computeCycleTime(scopedTasks, cutoffMs)

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    days,
    includeAuditPlans,
    tasksAnalyzed: scopedTasks.length,
    totalTransitions: windowTransitions.length,
    recordedTransitions,
    inferredTransitions,
    flows,
    daily,
    churn,
    cycleTime,
    blockStats: {
      currentlyBlocked,
      tasksEverBlocked: blockedTaskIds.size,
      totalBlockTransitions,
      unblockedCount,
      releasedToOpenCount,
      reopenedFromClosedCount,
    },
    recentTransitions,
  }
}
