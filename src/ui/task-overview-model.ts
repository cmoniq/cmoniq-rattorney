import { roomPlanIncludesNow } from "../core/room-plan.js"
import { matchesTagsFilter } from "../core/tags.js"
import type { TaskDelivery } from "../core/task-delivery.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import { cloneTaskWakeUp, type TaskWakeUp } from "../core/task-wakeup.js"
import { ALL_TASK_STATUSES, isClaimActive, isTaskReady, type Task, type TaskNote, type TaskResolution, type TaskStatus } from "../core/work-model.js"
import { summarizeTaskFocus, summarizeVerification, type TaskBatchSummary, type TaskClaimSummary, type TaskFocusSummary, type TaskVerificationSummary } from "../core/work-summary.js"

/** Chain name for machine-generated audit-plans tasks omitted by default (SRQ-RAT-014). */
export const AUDIT_PLANS_CHAIN = "audit-plans"

const STATUS_SORT_ORDER: Readonly<Record<TaskStatus, number>> = {
  blocked: 0,
  ongoing: 1,
  open: 2,
  backlog: 3,
  resolved: 4,
  declined: 5,
  dropped: 6,
  superseded: 7,
}

const TERMINAL_STATUSES = new Set<TaskStatus>(["resolved", "declined", "dropped", "superseded"])

/** Query filters supported by the read-only task overview API. */
export interface TaskOverviewFilter {
  readonly project?: string
  readonly statuses?: readonly TaskStatus[]
  readonly chain?: string
  readonly tags?: readonly string[]
  readonly model?: string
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
}

/** Task row returned by `GET /api/tasks` for both Table and Status Board views. */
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
  readonly claim?: TaskClaimSummary
  readonly claimActive: boolean
  readonly batch?: TaskBatchSummary
  readonly delivery?: TaskDelivery
  readonly taskFocusSummary?: TaskFocusSummary
  readonly wakeUp?: TaskWakeUp
  readonly verificationSummary: TaskVerificationSummary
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
  readonly ready: number
  readonly claimed: number
  readonly blocked: number
  readonly batch: number
  readonly auditPlansHidden: number
  readonly auditPlansTotal: number
}

/** Full JSON payload answered by `GET /api/tasks`. */
export interface TaskOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly includeAuditPlans: boolean
  readonly counts: TaskOverviewCounts
  readonly projects: readonly TaskFacetCount[]
  readonly chains: readonly TaskFacetCount[]
  readonly tags: readonly TaskFacetCount[]
  readonly models: readonly TaskFacetCount[]
  readonly totalMatching: number
  readonly tasks: readonly TaskOverviewItem[]
}

/** Enriched full task record answered by `GET /api/tasks/:id`. */
export interface TaskDetail extends Task {
  readonly shortId: string
  readonly isReady: boolean
  readonly claimActive: boolean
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
  readonly task: TaskDetail
}

function collectRequirementIds(task: Task): string[] {
  const ids: string[] = []
  for (const ref of task.requirements ?? []) {
    for (const id of ref.prqs ?? []) ids.push(id)
    for (const id of ref.ucs ?? []) ids.push(id)
    for (const id of ref.srqs ?? []) ids.push(id)
  }
  return ids
}

function buildReverseDependencies(allTasks: readonly Task[]): Map<string, Task[]> {
  const blocksById = new Map<string, Task[]>()
  for (const task of allTasks) {
    for (const predId of task.blockedBy) {
      let list = blocksById.get(predId)
      if (!list) {
        list = []
        blocksById.set(predId, list)
      }
      list.push(task)
    }
  }
  return blocksById
}

function toTaskRef(task: Task): TaskRef {
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    status: task.status,
  }
}

const MAX_OVERVIEW_NOTE_CHARS = 240

function compactLatestNote(note: TaskNote | undefined): TaskNote | undefined {
  if (!note) return undefined
  if (note.text.length <= MAX_OVERVIEW_NOTE_CHARS) return note
  return { ...note, text: `${note.text.slice(0, MAX_OVERVIEW_NOTE_CHARS - 1)}…` }
}

function toOverviewItem(
  task: Task,
  byId: ReadonlyMap<string, Task>,
  blocksById: ReadonlyMap<string, readonly Task[]>,
  nowMs: number,
): TaskOverviewItem {
  const claimActive = isClaimActive(task.claim, nowMs)
  const unresolvedBlockersCount = task.blockedBy.filter((id) => byId.get(id)?.status !== "resolved").length
  const latestNote = compactLatestNote(task.notes.length > 0 ? task.notes[task.notes.length - 1] : undefined)
  const requirementIds = collectRequirementIds(task)
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    status: task.status,
    project: task.project,
    ...(task.chain ? { chain: task.chain } : {}),
    tags: [...(task.tags ?? [])],
    blockedBy: [...task.blockedBy],
    unresolvedBlockersCount,
    blocksCount: blocksById.get(task.id)?.length ?? 0,
    ...(task.claim
      ? {
          claim: {
            sessionId: task.claim.sessionId,
            ...(task.claim.worktree ? { worktree: task.claim.worktree } : {}),
            ...(task.claim.branch ? { branch: task.claim.branch } : {}),
            claimedAt: task.claim.claimedAt,
            leaseExpiresAt: task.claim.leaseExpiresAt,
            attempt: task.claim.attempt,
          },
        }
      : {}),
    claimActive,
    ...(task.batch
      ? {
          batch: {
            model: task.batch.model,
            roomEstimate: task.batch.roomEstimate,
            ...(task.batch.roomPlan
              ? { roomPlanKind: task.batch.roomPlan.kind, roomPlan: task.batch.roomPlan }
              : {}),
            readyNow: roomPlanIncludesNow(task.batch.roomPlan, nowMs),
          },
        }
      : {}),
    ...(task.delivery ? { delivery: { ...task.delivery } } : {}),
    ...(task.taskFocus && task.taskFocus.length > 0 ? { taskFocusSummary: summarizeTaskFocus(task.taskFocus) } : {}),
    ...(task.wakeUp ? { wakeUp: cloneTaskWakeUp(task.wakeUp) } : {}),
    verificationSummary: summarizeVerification(task.verification),
    notesCount: task.notes.length,
    ...(latestNote ? { latestNote } : {}),
    commitsCount: task.commits.length,
    requirementsCount: requirementIds.length,
    ...(requirementIds.length > 0 ? { requirementIds } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.closedAt ? { closedAt: task.closedAt } : {}),
    ...(task.resolution ? { resolution: task.resolution } : {}),
    isReady: isTaskReady(task, byId, nowMs),
    isAuditPlan: task.chain === AUDIT_PLANS_CHAIN,
  }
}

function compareOverviewItems(left: TaskOverviewItem, right: TaskOverviewItem): number {
  const statusDiff = STATUS_SORT_ORDER[left.status] - STATUS_SORT_ORDER[right.status]
  if (statusDiff !== 0) return statusDiff
  if (left.isReady !== right.isReady) return left.isReady ? -1 : 1
  return right.updatedAt.localeCompare(left.updatedAt)
}

function collectFacets(items: readonly TaskOverviewItem[], pick: (item: TaskOverviewItem) => string | undefined): TaskFacetCount[] {
  const map = new Map<string, number>()
  for (const item of items) {
    const key = pick(item)
    if (!key) continue
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function collectMultiFacets(
  items: readonly TaskOverviewItem[],
  pick: (item: TaskOverviewItem) => readonly string[],
): TaskFacetCount[] {
  const map = new Map<string, number>()
  for (const item of items) {
    for (const key of pick(item)) {
      if (!key) continue
      map.set(key, (map.get(key) ?? 0) + 1)
    }
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

function matchesSearchQuery(item: TaskOverviewItem, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase()
  if (!needle) return true
  const haystack = [
    item.id,
    item.shortId,
    item.title,
    item.project,
    item.chain ?? "",
    ...item.tags,
    item.claim?.sessionId ?? "",
    item.claim?.branch ?? "",
    item.batch?.model ?? "",
    item.delivery?.next ?? "",
    item.delivery?.host ?? "",
    ...(item.requirementIds ?? []),
  ]
    .join(" ")
    .toLowerCase()
  return haystack.includes(needle)
}

/** Build the read-only task overview payload from stored tasks and optional query filters. */
export function buildTaskOverview(
  allTasks: readonly Task[],
  filter: TaskOverviewFilter = {},
  nowMs: number = Date.now(),
): TaskOverviewResponse {
  const byId = new Map<string, Task>(allTasks.map((task) => [task.id, task]))
  const blocksById = buildReverseDependencies(allTasks)
  const includeAuditPlans = filter.includeAuditPlans === true || filter.chain === AUDIT_PLANS_CHAIN
  const auditPlansTotal = allTasks.filter((task) => task.chain === AUDIT_PLANS_CHAIN).length

  const scopedTasks = includeAuditPlans
    ? allTasks
    : allTasks.filter((task) => task.chain !== AUDIT_PLANS_CHAIN)
  const scopedItems = scopedTasks.map((task) => toOverviewItem(task, byId, blocksById, nowMs))

  const byStatus = Object.fromEntries(ALL_TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>
  let active = 0, terminal = 0, ready = 0, claimed = 0, blocked = 0, batch = 0
  for (const item of scopedItems) {
    byStatus[item.status] += 1
    if (TERMINAL_STATUSES.has(item.status)) terminal += 1
    else active += 1
    if (item.isReady) ready += 1
    if (item.claimActive) claimed += 1
    if (item.status === "blocked") blocked += 1
    if (item.batch) batch += 1
  }

  const projects = collectFacets(scopedItems, (item) => item.project)
  const chains = collectFacets(scopedItems, (item) => item.chain)
  const tags = collectMultiFacets(scopedItems, (item) => item.tags)
  const models = collectFacets(scopedItems, (item) => item.batch?.model)

  const statusSet = filter.statuses && filter.statuses.length > 0 ? new Set(filter.statuses) : undefined
  const matching = scopedItems
    .filter((item) => {
      if (filter.activeOnly && TERMINAL_STATUSES.has(item.status)) return false
      if (filter.project && item.project !== filter.project) return false
      if (statusSet && !statusSet.has(item.status)) return false
      if (filter.chain && item.chain !== filter.chain) return false
      if (!matchesTagsFilter(item.tags, filter.tags)) return false
      if (filter.model && item.batch?.model !== filter.model) return false
      if (filter.readyOnly && !item.isReady) return false
      if (filter.batchOnly && !item.batch) return false
      if (filter.query && !matchesSearchQuery(item, filter.query)) return false
      return true
    })
    .sort(compareOverviewItems)

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    includeAuditPlans,
    counts: { total: scopedItems.length, active, terminal, byStatus, ready, claimed, blocked, batch, auditPlansHidden: includeAuditPlans ? 0 : auditPlansTotal, auditPlansTotal },
    projects, chains, tags, models,
    totalMatching: matching.length,
    tasks: matching,
  }
}

/** Build the enriched read-only detail payload for a single task. */
export function buildTaskDetail(
  task: Task,
  allTasks: readonly Task[],
  nowMs: number = Date.now(),
): TaskDetailResponse {
  const byId = new Map<string, Task>(allTasks.map((entry) => [entry.id, entry]))
  const blocksById = buildReverseDependencies(allTasks)
  const predecessors: TaskRef[] = task.blockedBy.map((predId) => {
    const found = byId.get(predId)
    if (found) return toTaskRef(found)
    return { id: predId, shortId: deriveShortTaskId(predId), title: "(missing task)", status: "blocked" }
  })
  const unresolvedBlockers = predecessors.filter((pred) => pred.status !== "resolved")
  const blocks = (blocksById.get(task.id) ?? []).map(toTaskRef)

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    task: {
      ...task,
      shortId: deriveShortTaskId(task.id),
      isReady: isTaskReady(task, byId, nowMs),
      claimActive: isClaimActive(task.claim, nowMs),
      ...(task.batch ? { batchReadyNow: roomPlanIncludesNow(task.batch.roomPlan, nowMs) } : {}),
      predecessors,
      unresolvedBlockers,
      blocks,
      verificationSummary: summarizeVerification(task.verification),
      ...(task.taskFocus && task.taskFocus.length > 0
        ? { taskFocusSummary: summarizeTaskFocus(task.taskFocus) }
        : {}),
    },
  }
}
