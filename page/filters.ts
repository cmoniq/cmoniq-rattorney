import type { SortMode, TaskOverviewItem, TaskStatus, ViewMode } from "./types.js"

const CLOSED_OTHER_STATUSES: readonly TaskStatus[] = ["declined", "dropped", "superseded"]

const STATUS_PRIORITY: Readonly<Record<TaskStatus, number>> = {
  blocked: 0,
  ongoing: 1,
  open: 2,
  backlog: 3,
  resolved: 4,
  declined: 5,
  dropped: 6,
  superseded: 7,
}

export interface FilterState {
  view: ViewMode
  sort: SortMode
  project: string
  chain: string
  query: string
  statuses: Set<TaskStatus>
  readyOnly: boolean
  batchOnly: boolean
  claimedOnly: boolean
  includeAuditPlans: boolean
  selectedTaskId: string
}

const VALID_STATUSES = new Set<TaskStatus>([
  "backlog",
  "open",
  "ongoing",
  "blocked",
  "resolved",
  "dropped",
  "declined",
  "superseded",
])

const VALID_SORTS = new Set<SortMode>(["status", "updated", "created", "project", "title"])

/** Parse initial filter state from the current browser query string. */
export function readFilterStateFromUrl(search: string): FilterState {
  const params = new URLSearchParams(search)
  const view: ViewMode = params.get("view") === "board" ? "board" : "table"
  const rawSort = params.get("sort") as SortMode | null
  const sort: SortMode = rawSort && VALID_SORTS.has(rawSort) ? rawSort : "status"
  const statuses = new Set<TaskStatus>()
  const rawStatus = params.get("status")
  if (rawStatus) {
    for (const entry of rawStatus.split(",")) {
      const value = entry.trim() as TaskStatus
      if (VALID_STATUSES.has(value)) statuses.add(value)
    }
  }
  return {
    view,
    sort,
    project: params.get("project")?.trim() ?? "",
    chain: params.get("chain")?.trim() ?? "",
    query: params.get("q")?.trim() ?? "",
    statuses,
    readyOnly: params.get("ready") === "1",
    batchOnly: params.get("batch") === "1",
    claimedOnly: params.get("claimed") === "1",
    includeAuditPlans: params.get("audit") === "1",
    selectedTaskId: params.get("task")?.trim() ?? "",
  }
}

/** Reflect active view and filter state cleanly in the URL without reloading. */
export function writeFilterStateToUrl(state: FilterState): void {
  const params = new URLSearchParams()
  if (state.view !== "table") params.set("view", state.view)
  if (state.sort !== "status") params.set("sort", state.sort)
  if (state.project) params.set("project", state.project)
  if (state.chain) params.set("chain", state.chain)
  if (state.query) params.set("q", state.query)
  if (state.statuses.size > 0) params.set("status", [...state.statuses].join(","))
  if (state.readyOnly) params.set("ready", "1")
  if (state.batchOnly) params.set("batch", "1")
  if (state.claimedOnly) params.set("claimed", "1")
  if (state.includeAuditPlans) params.set("audit", "1")
  if (state.selectedTaskId) params.set("task", state.selectedTaskId)
  const qs = params.toString()
  const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname
  window.history.replaceState(null, "", nextUrl)
}

export function hasActiveFilters(state: FilterState): boolean {
  return Boolean(
    state.project ||
      state.chain ||
      state.query ||
      state.statuses.size > 0 ||
      state.readyOnly ||
      state.batchOnly ||
      state.claimedOnly,
  )
}

export function resetFilters(state: FilterState): void {
  state.project = ""
  state.chain = ""
  state.query = ""
  state.statuses.clear()
  state.readyOnly = false
  state.batchOnly = false
  state.claimedOnly = false
}

export function hasClosedOtherSelected(state: FilterState): boolean {
  return CLOSED_OTHER_STATUSES.every((status) => state.statuses.has(status))
}

export function toggleClosedOther(state: FilterState): void {
  if (hasClosedOtherSelected(state)) {
    for (const status of CLOSED_OTHER_STATUSES) state.statuses.delete(status)
  } else {
    for (const status of CLOSED_OTHER_STATUSES) state.statuses.add(status)
  }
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
    item.claim?.sessionId ?? "",
    item.claim?.branch ?? "",
    item.batch?.model ?? "",
    item.delivery?.next ?? "",
    item.delivery?.host ?? "",
  ]
    .join(" ")
    .toLowerCase()
  return haystack.includes(needle)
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
  const st = STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status]
  if (st !== 0) return st
  if (left.isReady !== right.isReady) return left.isReady ? -1 : 1
  return right.updatedAt.localeCompare(left.updatedAt)
}

/** Filter and sort fetched task items client-side for immediate interactive response. */
export function filterAndSortTasks(
  items: readonly TaskOverviewItem[],
  state: FilterState,
): TaskOverviewItem[] {
  return items
    .filter((item) => {
      if (state.project && item.project !== state.project) return false
      if (state.chain && item.chain !== state.chain) return false
      if (state.statuses.size > 0 && !state.statuses.has(item.status)) return false
      if (state.readyOnly && !item.isReady) return false
      if (state.batchOnly && !item.batch) return false
      if (state.claimedOnly && !item.claimActive) return false
      if (state.query && !matchesSearch(item, state.query)) return false
      return true
    })
    .sort((left, right) => compareTasks(left, right, state.sort))
}
