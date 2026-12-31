import { roomPlanIncludesNow } from "../core/room-plan.js"
import { matchesTagsFilter } from "../core/tags.js"
import {
  classifyTask,
  classifyTasks,
  EFFECTIVE_STATUS_SORT_ORDER,
  EFFECTIVE_TASK_STATUSES,
  isClosedTaskStatus,
  type EffectiveTaskStatus,
  type TaskClassification,
} from "../core/task-classification.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import { cloneTaskHandoff, matchesTaskHandoffFilter } from "../core/task-handoff.js"
import { cloneTaskLinks } from "../core/task-links.js"
import { cloneTaskWakeUp } from "../core/task-wakeup.js"
import { ALL_TASK_STATUSES, type Task, type TaskNote, type TaskStatus } from "../core/work-model.js"
import { summarizeTaskFocus, summarizeVerification } from "../core/work-summary.js"
import type {
  TaskDetail,
  TaskDetailResponse,
  TaskFacetCount,
  TaskOverviewCounts,
  TaskOverviewFilter,
  TaskOverviewItem,
  TaskOverviewResponse,
  TaskRef,
} from "./task-overview-types.js"
export type {
  TaskDetail,
  TaskDetailResponse,
  TaskFacetCount,
  TaskOverviewCounts,
  TaskOverviewFilter,
  TaskOverviewItem,
  TaskOverviewResponse,
  TaskRef,
} from "./task-overview-types.js"

import { AUDIT_PLANS_CHAIN } from "../store/types.js"
export { AUDIT_PLANS_CHAIN }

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

function toTaskRef(task: Task, classification?: TaskClassification): TaskRef {
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    status: task.status,
    ...(classification ? { effectiveStatus: classification.effectiveStatus } : {}),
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
  classification: TaskClassification,
  blocksById: ReadonlyMap<string, readonly Task[]>,
  nowMs: number,
): TaskOverviewItem {
  const latestNote = compactLatestNote(task.notes.length > 0 ? task.notes[task.notes.length - 1] : undefined)
  const requirementIds = collectRequirementIds(task)
  return {
    id: task.id,
    shortId: deriveShortTaskId(task.id),
    title: task.title,
    status: task.status,
    effectiveStatus: classification.effectiveStatus,
    holdReasons: [...classification.holdReasons],
    project: task.project,
    ...(task.chain ? { chain: task.chain } : {}),
    tags: [...(task.tags ?? [])],
    blockedBy: [...task.blockedBy],
    unresolvedBlockersCount: classification.unresolvedBlockersCount,
    deadlockedBlockersCount: classification.deadlockedBlockersCount,
    blockedPredecessorsCount: classification.blockedPredecessorsCount,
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
    claimActive: classification.claimActive,
    leaseExpired: classification.leaseExpired,
    ...(task.veto ? { veto: { ...task.veto } } : {}),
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
    ...(task.handoff ? { handoff: cloneTaskHandoff(task.handoff) } : {}),
    ...(task.links?.length ? { links: cloneTaskLinks(task.links) } : {}),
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
    isReady: classification.isReady,
    isAuditPlan: task.chain === AUDIT_PLANS_CHAIN,
  }
}

function compareOverviewItems(left: TaskOverviewItem, right: TaskOverviewItem): number {
  const effectiveDiff = EFFECTIVE_STATUS_SORT_ORDER[left.effectiveStatus] - EFFECTIVE_STATUS_SORT_ORDER[right.effectiveStatus]
  if (effectiveDiff !== 0) return effectiveDiff
  if (left.effectiveStatus === "ongoing" && left.claimActive !== right.claimActive) {
    return left.claimActive ? -1 : 1
  }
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
    item.handoff?.to ?? "",
    item.handoff?.host ?? "",
    item.handoff?.summary ?? "",
    ...(item.requirementIds ?? []),
  ]
    .join(" ")
    .toLowerCase()
  return haystack.includes(needle)
}

function collectTaskHosts(item: TaskOverviewItem): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of [item.handoff?.host, item.delivery?.host]) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    out.push(candidate)
  }
  return out
}

/** Build the read-only task overview payload from stored tasks and optional query filters. */
export function buildTaskOverview(
  allTasks: readonly Task[],
  filter: TaskOverviewFilter = {},
  nowMs: number = Date.now(),
  localHost?: string,
): TaskOverviewResponse {
  const byId = new Map<string, Task>(allTasks.map((task) => [task.id, task]))
  const blocksById = buildReverseDependencies(allTasks)
  const includeAuditPlans = filter.includeAuditPlans === true || filter.chain === AUDIT_PLANS_CHAIN
  const auditPlansTotal = allTasks.filter((task) => task.chain === AUDIT_PLANS_CHAIN).length

  const scopedTasks = includeAuditPlans
    ? allTasks
    : allTasks.filter((task) => task.chain !== AUDIT_PLANS_CHAIN)
  const classifications = classifyTasks(scopedTasks, byId, nowMs)
  const scopedItems = scopedTasks.map((task) =>
    toOverviewItem(task, classifications.get(task.id)!, blocksById, nowMs),
  )

  const byStatus = Object.fromEntries(ALL_TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>
  const byEffectiveStatus = Object.fromEntries(
    EFFECTIVE_TASK_STATUSES.map((status) => [status, 0]),
  ) as Record<EffectiveTaskStatus, number>
  let active = 0, terminal = 0, ready = 0, claimed = 0, blocked = 0, humanHandoff = 0, agentHandoff = 0, handoffScheduled = 0, waiting = 0, staleLease = 0, vetoed = 0, batch = 0
  for (const item of scopedItems) {
    if (Object.prototype.hasOwnProperty.call(byStatus, item.status)) {
      byStatus[item.status] += 1
    }
    byEffectiveStatus[item.effectiveStatus] += 1
    if (item.effectiveStatus === "closed" || isClosedTaskStatus(item.status)) terminal += 1
    else active += 1
    if (item.isReady) ready += 1
    if (item.claimActive) claimed += 1
    if (item.effectiveStatus === "blocked") blocked += 1
    if (item.effectiveStatus === "blocked" && item.holdReasons.includes("human-handoff")) humanHandoff += 1
    if (item.effectiveStatus !== "closed" && item.handoff?.to === "agent") agentHandoff += 1
    if (item.effectiveStatus !== "closed" && item.holdReasons.includes("handoff-wait")) handoffScheduled += 1
    if (item.effectiveStatus === "waiting") waiting += 1
    if (item.effectiveStatus === "ongoing" && item.leaseExpired) staleLease += 1
    if (item.veto) vetoed += 1
    if (item.batch) batch += 1
  }

  const projects = collectFacets(scopedItems, (item) => item.project)
  const chains = collectFacets(scopedItems, (item) => item.chain)
  const tags = collectMultiFacets(scopedItems, (item) => item.tags)
  const models = collectFacets(scopedItems, (item) => item.batch?.model)
  const hosts = collectMultiFacets(
    scopedItems.filter((item) => item.effectiveStatus !== "closed"),
    collectTaskHosts,
  )

  const statusSet = filter.statuses && filter.statuses.length > 0 ? new Set(filter.statuses) : undefined
  const effectiveSet =
    filter.effectiveStatuses && filter.effectiveStatuses.length > 0
      ? new Set(filter.effectiveStatuses)
      : undefined
  const matching = scopedItems
    .filter((item) => {
      if (filter.activeOnly && item.effectiveStatus === "closed") return false
      if (filter.project && item.project !== filter.project) return false
      if (statusSet && !statusSet.has(item.status)) return false
      if (effectiveSet && !effectiveSet.has(item.effectiveStatus)) return false
      if (filter.chain && item.chain !== filter.chain) return false
      if (!matchesTagsFilter(item.tags, filter.tags)) return false
      if (filter.model && item.batch?.model !== filter.model) return false
      if (
        !matchesTaskHandoffFilter(item, {
          handoffTo: filter.handoffTo,
          host: filter.host,
          readyMode: filter.readyOnly === true,
        })
      ) {
        return false
      }
      if (filter.readyOnly && !item.isReady) return false
      if (filter.batchOnly && !item.batch) return false
      if (filter.query && !matchesSearchQuery(item, filter.query)) return false
      return true
    })
    .sort(compareOverviewItems)

  const trimmedHost = localHost?.trim() || undefined
  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    includeAuditPlans,
    ...(trimmedHost ? { localHost: trimmedHost } : {}),
    counts: {
      total: scopedItems.length,
      active,
      terminal,
      byStatus,
      byEffectiveStatus,
      ready,
      claimed,
      blocked,
      humanHandoff,
      agentHandoff,
      handoffScheduled,
      waiting,
      staleLease,
      vetoed,
      batch,
      auditPlansHidden: includeAuditPlans ? 0 : auditPlansTotal,
      auditPlansTotal,
    },
    projects, chains, tags, models, hosts,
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
  const classification = classifyTask(task, byId, nowMs)
  const predecessors: TaskRef[] = task.blockedBy.map((predId) => {
    const found = byId.get(predId)
    if (found) return toTaskRef(found, classifyTask(found, byId, nowMs))
    return {
      id: predId,
      shortId: deriveShortTaskId(predId),
      title: "(missing task)",
      status: "blocked",
      effectiveStatus: "blocked",
    }
  })
  const unresolvedBlockers = predecessors.filter((pred) => pred.status !== "resolved")
  const blocks = (blocksById.get(task.id) ?? []).map((dep) => toTaskRef(dep, classifyTask(dep, byId, nowMs)))

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    task: {
      ...task,
      shortId: deriveShortTaskId(task.id),
      effectiveStatus: classification.effectiveStatus,
      holdReasons: [...classification.holdReasons],
      deadlockedBlockersCount: classification.deadlockedBlockersCount,
      blockedPredecessorsCount: classification.blockedPredecessorsCount,
      isReady: classification.isReady,
      claimActive: classification.claimActive,
      leaseExpired: classification.leaseExpired,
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
