import type { FilterState } from "./filters.js"
import type {
  EffectiveTaskStatus,
  SortMode,
  TaskOverviewItem,
  TaskStatus,
  UpdatedWindow,
} from "./types.js"

const TERMINAL_STATUSES = new Set<string>(["resolved", "declined", "dropped", "superseded", "closed", "wont-do"])

const WINDOW_MS: Readonly<Record<Exclude<UpdatedWindow, "">, number>> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
}

const EFFECTIVE_STATUS_PRIORITY: Readonly<Record<EffectiveTaskStatus, number>> = {
  blocked: 0,
  ongoing: 1,
  open: 2,
  waiting: 3,
  backlog: 4,
  closed: 5,
}

export function isTerminalTaskStatus(status: TaskStatus | string): boolean {
  return TERMINAL_STATUSES.has(status)
}

/** Return the task's canonical effective classification (falling back only for partial test fixtures). */
export function effectiveStatusOf(item: TaskOverviewItem): EffectiveTaskStatus {
  if (item.effectiveStatus) return item.effectiveStatus
  if (TERMINAL_STATUSES.has(item.status)) return "closed"
  if (item.veto) return "blocked"
  if (item.status === "blocked") return "blocked"
  if (item.status === "ongoing") return "ongoing"
  if (item.status === "backlog") return "backlog"
  if ((item.deadlockedBlockersCount ?? 0) > 0 || (item.blockedPredecessorsCount ?? 0) > 0) return "blocked"
  if (item.handoff?.after) {
    const parsed = Date.parse(item.handoff.after.length === 10 ? `${item.handoff.after}T00:00:00.000Z` : item.handoff.after)
    if (!Number.isNaN(parsed) && parsed > Date.now()) return "waiting"
  }
  if (item.handoff?.to === "human") return "blocked"
  if (item.unresolvedBlockersCount > 0 || (item.batch && item.batch.readyNow === false)) return "waiting"
  return "open"
}

function matchesSearch(item: TaskOverviewItem, rawQuery: string): boolean {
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

/** Check whether a task matches the filter state, with optional partial overrides for live facet counts. */
export function matchesTaskFilter(
  item: TaskOverviewItem,
  state: FilterState,
  overrides: Partial<FilterState> = {},
  nowMs: number = Date.now(),
): boolean {
  const activeOnly = overrides.activeOnly !== undefined ? overrides.activeOnly : state.activeOnly
  const statuses = overrides.statuses !== undefined ? overrides.statuses : state.statuses
  const effectiveStatuses =
    overrides.effectiveStatuses !== undefined ? overrides.effectiveStatuses : state.effectiveStatuses
  const project = overrides.project !== undefined ? overrides.project : state.project
  const chain = overrides.chain !== undefined ? overrides.chain : state.chain
  const tag = overrides.tag !== undefined ? overrides.tag : state.tag
  const model = overrides.model !== undefined ? overrides.model : state.model
  const host = overrides.host !== undefined ? overrides.host : state.host
  const handoffTo = overrides.handoffTo !== undefined ? overrides.handoffTo : state.handoffTo
  const excludeHumanHandoff =
    overrides.excludeHumanHandoff !== undefined ? overrides.excludeHumanHandoff : state.excludeHumanHandoff
  const updatedWindow = overrides.updatedWindow !== undefined ? overrides.updatedWindow : state.updatedWindow
  const query = overrides.query !== undefined ? overrides.query : state.query
  const readyOnly = overrides.readyOnly !== undefined ? overrides.readyOnly : state.readyOnly
  const batchMode = overrides.batchMode !== undefined ? overrides.batchMode : state.batchMode
  const claimMode = overrides.claimMode !== undefined ? overrides.claimMode : state.claimMode
  const hasBlockersOnly = overrides.hasBlockersOnly !== undefined ? overrides.hasBlockersOnly : state.hasBlockersOnly
  const checksFailingOnly =
    overrides.checksFailingOnly !== undefined ? overrides.checksFailingOnly : state.checksFailingOnly
  const hasNotesOnly = overrides.hasNotesOnly !== undefined ? overrides.hasNotesOnly : state.hasNotesOnly

  const effective = effectiveStatusOf(item)
  if (activeOnly && effective === "closed") return false
  if (statuses.size > 0 && effectiveStatuses.size > 0) {
    if (!statuses.has(item.status) && !effectiveStatuses.has(effective)) return false
  } else {
    if (statuses.size > 0 && !statuses.has(item.status)) return false
    if (effectiveStatuses.size > 0 && !effectiveStatuses.has(effective)) return false
  }
  if (project && item.project !== project) return false
  if (chain && item.chain !== chain) return false
  if (tag && !item.tags.includes(tag)) return false
  if (model && item.batch?.model !== model) return false
  if (handoffTo === "any" && !item.handoff) return false
  if (handoffTo === "human" && item.handoff?.to !== "human") return false
  if (handoffTo === "agent" && item.handoff?.to !== "agent") return false
  if (excludeHumanHandoff && item.holdReasons.includes("human-handoff")) return false
  if (host) {
    if (readyOnly) {
      const taskHost = item.handoff?.host ?? item.delivery?.host
      if (taskHost && taskHost !== host) return false
    } else {
      const matchesHandoffHost = item.handoff?.host === host
      const matchesDeliveryHost = !item.handoff?.host && item.delivery?.host === host
      if (!matchesHandoffHost && !matchesDeliveryHost) return false
    }
  }
  if (updatedWindow) {
    const updatedMs = Date.parse(item.updatedAt)
    if (Number.isNaN(updatedMs) || nowMs - updatedMs > WINDOW_MS[updatedWindow]) return false
  }
  if (readyOnly && !item.isReady) return false
  if (batchMode === "batch" && !item.batch) return false
  if (batchMode === "manual" && item.batch) return false
  if (claimMode === "claimed" && !item.claimActive) return false
  if (claimMode === "unclaimed" && item.claimActive) return false
  if (hasBlockersOnly && item.unresolvedBlockersCount === 0) return false
  if (checksFailingOnly && item.verificationSummary.failed === 0) return false
  if (hasNotesOnly && item.notesCount === 0) return false
  if (query && !matchesSearch(item, query)) return false
  return true
}

/** Check whether a task matches shared scope filters (ignoring status/activeOnly, for Planned & Closed views). */
export function matchesSharedScopeFilters(
  item: TaskOverviewItem,
  state: FilterState,
  nowMs: number = Date.now(),
): boolean {
  return matchesTaskFilter(
    item,
    state,
    {
      activeOnly: false,
      statuses: new Set<TaskStatus>(),
      effectiveStatuses: new Set<EffectiveTaskStatus>(),
      excludeHumanHandoff: false,
    },
    nowMs,
  )
}

function compareTasks(left: TaskOverviewItem, right: TaskOverviewItem, sort: SortMode): number {
  if (sort === "updated") return right.updatedAt.localeCompare(left.updatedAt)
  if (sort === "created") return right.createdAt.localeCompare(left.createdAt)
  if (sort === "project") {
    const proj = left.project.localeCompare(right.project)
    if (proj !== 0) return proj
    return left.title.localeCompare(right.title)
  }
  if (sort === "title") return left.title.localeCompare(right.title)
  const leftEff = effectiveStatusOf(left)
  const rightEff = effectiveStatusOf(right)
  const st = EFFECTIVE_STATUS_PRIORITY[leftEff] - EFFECTIVE_STATUS_PRIORITY[rightEff]
  if (st !== 0) return st
  if (leftEff === "ongoing" && left.claimActive !== right.claimActive) {
    return left.claimActive ? -1 : 1
  }
  if (left.isReady !== right.isReady) return left.isReady ? -1 : 1
  return right.updatedAt.localeCompare(left.updatedAt)
}

/** Filter and sort fetched task items client-side for immediate interactive response. */
export function filterAndSortTasks(
  items: readonly TaskOverviewItem[],
  state: FilterState,
  nowMs: number = Date.now(),
): TaskOverviewItem[] {
  return items
    .filter((item) => matchesTaskFilter(item, state, {}, nowMs))
    .sort((left, right) => compareTasks(left, right, state.sort))
}
