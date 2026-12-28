import { EMBED_PANE_VALUE, NARROW_CARDS_BREAKPOINT_PX, syncOpenFullLink } from "./embed-and-deep-link.js"
import type {
  AnalyticsWindow,
  BatchFilterMode,
  ChainFilterMode,
  ClaimFilterMode,
  GroupByMode,
  SortMode,
  TaskOverviewItem,
  TaskStatus,
  UpdatedWindow,
  ViewMode,
} from "./types.js"

const CLOSED_OTHER_STATUSES: readonly TaskStatus[] = ["declined", "dropped", "superseded"]
const TERMINAL_STATUSES = new Set<TaskStatus>(["resolved", "declined", "dropped", "superseded"])

const WINDOW_MS: Readonly<Record<Exclude<UpdatedWindow, "">, number>> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
}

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
  groupBy: GroupByMode
  collapsedProjects: Set<string>
  collapsedTags: Set<string>
  activeOnly: boolean
  project: string
  chain: string
  tag: string
  model: string
  updatedWindow: UpdatedWindow
  query: string
  statuses: Set<TaskStatus>
  readyOnly: boolean
  batchMode: BatchFilterMode
  claimMode: ClaimFilterMode
  hasBlockersOnly: boolean
  checksFailingOnly: boolean
  hasNotesOnly: boolean
  includeAuditPlans: boolean
  analyticsDays: AnalyticsWindow
  chainFilter: ChainFilterMode
  chainLimit: number
  closedStatusFilter: TaskStatus | ""
  filtersExpanded: boolean
  selectedTaskId: string
  selectedIncidentId: string
  selectedSessionId: string
  embedPane: boolean
  themeHint: string
  visibleLimit: number
}

/** Default number of task tickets/rows rendered per page before "Show more". */
export const DEFAULT_VISIBLE_LIMIT = 60

const VALID_VIEWS = new Set<ViewMode>(["requests", "tickets", "chains", "board", "planned", "closed", "changes", "table", "incidents", "memories"])
const VALID_CHAIN_FILTERS = new Set<ChainFilterMode>(["active", "feature", "special", "blocked", "completed", "all"])
const VALID_SORTS = new Set<SortMode>(["status", "updated", "created", "project", "title"])
const VALID_GROUPS = new Set<GroupByMode>(["", "project", "tag"])
const VALID_WINDOWS = new Set<UpdatedWindow>(["", "24h", "7d", "30d"])
const VALID_ANALYTICS_DAYS = new Set<AnalyticsWindow>(["14", "30", "all"])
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

/** Parse initial filter state from the current browser query string (defaults to active-only + tickets). */
export function readFilterStateFromUrl(
  search: string,
  options?: { readonly viewportWidth?: number },
): FilterState {
  const params = new URLSearchParams(search)
  const rawView = params.get("view") as ViewMode | null
  let view: ViewMode = rawView && VALID_VIEWS.has(rawView) ? rawView : "tickets"
  const viewportWidth = options?.viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : 1280)
  if (viewportWidth > 0 && viewportWidth < NARROW_CARDS_BREAKPOINT_PX && (view === "table" || view === "board")) {
    view = "tickets"
  }
  const rawTheme = params.get("theme")?.trim() ?? ""
  const themeHint = rawTheme === "dark" || rawTheme === "light" ? rawTheme : ""
  const rawSort = params.get("sort") as SortMode | null
  const sort: SortMode = rawSort && VALID_SORTS.has(rawSort) ? rawSort : "status"
  const rawGroup = (params.get("group") ?? "") as GroupByMode
  const groupBy: GroupByMode = VALID_GROUPS.has(rawGroup) ? rawGroup : ""
  const rawWindow = (params.get("updated") ?? "") as UpdatedWindow
  const updatedWindow: UpdatedWindow = VALID_WINDOWS.has(rawWindow) ? rawWindow : ""

  const statuses = new Set<TaskStatus>()
  const rawStatus = params.get("status")
  if (rawStatus) {
    for (const entry of rawStatus.split(",")) {
      const value = entry.trim() as TaskStatus
      if (VALID_STATUSES.has(value)) statuses.add(value)
    }
  }

  const selectsTerminal = [...statuses].some((status) => TERMINAL_STATUSES.has(status))
  const scopeParam = params.get("scope")
  const activeOnly = selectsTerminal ? false : scopeParam !== "all"

  const rawBatch = params.get("batch")
  const batchMode: BatchFilterMode =
    rawBatch === "1" || rawBatch === "batch" ? "batch" : rawBatch === "manual" ? "manual" : ""
  const rawClaim = params.get("claimed")
  const claimMode: ClaimFilterMode =
    rawClaim === "1" || rawClaim === "claimed" ? "claimed" : rawClaim === "unclaimed" ? "unclaimed" : ""
  const rawDays = (params.get("days") ?? "14") as AnalyticsWindow
  const analyticsDays: AnalyticsWindow = VALID_ANALYTICS_DAYS.has(rawDays) ? rawDays : "14"
  const rawChainFilter = (params.get("chainFilter") ?? "active") as ChainFilterMode
  const chainFilter: ChainFilterMode = VALID_CHAIN_FILTERS.has(rawChainFilter) ? rawChainFilter : "active"

  const hasAdvancedUrlFilter = Boolean(
    !activeOnly ||
      params.get("project")?.trim() ||
      params.get("chain")?.trim() ||
      params.get("tag")?.trim() ||
      params.get("model")?.trim() ||
      updatedWindow ||
      statuses.size > 0 ||
      params.get("ready") === "1" ||
      batchMode ||
      claimMode ||
      params.get("blockers") === "1" ||
      params.get("failing") === "1" ||
      params.get("notes") === "1" ||
      params.get("audit") === "1",
  )

  return {
    view,
    sort,
    groupBy,
    collapsedProjects: new Set<string>(),
    collapsedTags: new Set<string>(),
    activeOnly,
    project: params.get("project")?.trim() ?? "",
    chain: params.get("chain")?.trim() ?? "",
    tag: params.get("tag")?.trim() ?? "",
    model: params.get("model")?.trim() ?? "",
    updatedWindow,
    query: params.get("q")?.trim() ?? "",
    statuses,
    readyOnly: params.get("ready") === "1",
    batchMode,
    claimMode,
    hasBlockersOnly: params.get("blockers") === "1",
    checksFailingOnly: params.get("failing") === "1",
    hasNotesOnly: params.get("notes") === "1",
    includeAuditPlans: params.get("audit") === "1",
    analyticsDays,
    chainFilter,
    chainLimit: 20,
    closedStatusFilter: "",
    filtersExpanded: hasAdvancedUrlFilter,
    selectedTaskId: params.get("task")?.trim() ?? "",
    selectedIncidentId: params.get("incident")?.trim() ?? "",
    selectedSessionId: params.get("session")?.trim() ?? "",
    embedPane: params.get("embed") === EMBED_PANE_VALUE,
    themeHint,
    visibleLimit: DEFAULT_VISIBLE_LIMIT,
  }
}

/** Reflect active view and filter state cleanly in the URL without reloading. */
export function writeFilterStateToUrl(state: FilterState): void {
  const params = new URLSearchParams()
  if (state.view !== "tickets") params.set("view", state.view)
  if (state.sort !== "status") params.set("sort", state.sort)
  if (state.groupBy === "project" || state.groupBy === "tag") params.set("group", state.groupBy)
  if (!state.activeOnly) params.set("scope", "all")
  if (state.project) params.set("project", state.project)
  if (state.chain) params.set("chain", state.chain)
  if (state.tag) params.set("tag", state.tag)
  if (state.model) params.set("model", state.model)
  if (state.updatedWindow) params.set("updated", state.updatedWindow)
  if (state.query) params.set("q", state.query)
  if (state.statuses.size > 0) params.set("status", [...state.statuses].join(","))
  if (state.readyOnly) params.set("ready", "1")
  if (state.batchMode) params.set("batch", state.batchMode)
  if (state.claimMode) params.set("claimed", state.claimMode)
  if (state.hasBlockersOnly) params.set("blockers", "1")
  if (state.checksFailingOnly) params.set("failing", "1")
  if (state.hasNotesOnly) params.set("notes", "1")
  if (state.includeAuditPlans) params.set("audit", "1")
  if (state.analyticsDays !== "14") params.set("days", state.analyticsDays)
  if (state.chainFilter !== "active") params.set("chainFilter", state.chainFilter)
  if (state.selectedTaskId) params.set("task", state.selectedTaskId)
  if (state.selectedIncidentId) params.set("incident", state.selectedIncidentId)
  if (state.selectedSessionId) params.set("session", state.selectedSessionId)
  if (state.embedPane) params.set("embed", EMBED_PANE_VALUE)
  if (state.themeHint) params.set("theme", state.themeHint)
  const qs = params.toString()
  const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname
  window.history.replaceState(null, "", nextUrl)
  syncOpenFullLink()
}

/** Count how many filters differ from the clean active-only default (badge on Filters button). */
export function countActiveFilters(state: FilterState): number {
  let n = 0
  if (!state.activeOnly) n += 1
  if (state.project) n += 1
  if (state.chain) n += 1
  if (state.tag) n += 1
  if (state.model) n += 1
  if (state.updatedWindow) n += 1
  if (state.query) n += 1
  if (state.statuses.size > 0) n += 1
  if (state.readyOnly) n += 1
  if (state.batchMode) n += 1
  if (state.claimMode) n += 1
  if (state.hasBlockersOnly) n += 1
  if (state.checksFailingOnly) n += 1
  if (state.hasNotesOnly) n += 1
  if (state.includeAuditPlans) n += 1
  return n
}

export function resetFilters(state: FilterState): void {
  state.activeOnly = true
  state.project = ""
  state.chain = ""
  state.tag = ""
  state.model = ""
  state.updatedWindow = ""
  state.query = ""
  state.statuses.clear()
  state.readyOnly = false
  state.batchMode = ""
  state.claimMode = ""
  state.hasBlockersOnly = false
  state.checksFailingOnly = false
  state.hasNotesOnly = false
  state.visibleLimit = DEFAULT_VISIBLE_LIMIT
}

export function hasClosedOtherSelected(state: FilterState): boolean {
  return CLOSED_OTHER_STATUSES.every((status) => state.statuses.has(status))
}

export function toggleClosedOther(state: FilterState): void {
  if (hasClosedOtherSelected(state)) {
    for (const status of CLOSED_OTHER_STATUSES) state.statuses.delete(status)
  } else {
    state.activeOnly = false
    for (const status of CLOSED_OTHER_STATUSES) state.statuses.add(status)
  }
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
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
  const project = overrides.project !== undefined ? overrides.project : state.project
  const chain = overrides.chain !== undefined ? overrides.chain : state.chain
  const tag = overrides.tag !== undefined ? overrides.tag : state.tag
  const model = overrides.model !== undefined ? overrides.model : state.model
  const updatedWindow = overrides.updatedWindow !== undefined ? overrides.updatedWindow : state.updatedWindow
  const query = overrides.query !== undefined ? overrides.query : state.query
  const readyOnly = overrides.readyOnly !== undefined ? overrides.readyOnly : state.readyOnly
  const batchMode = overrides.batchMode !== undefined ? overrides.batchMode : state.batchMode
  const claimMode = overrides.claimMode !== undefined ? overrides.claimMode : state.claimMode
  const hasBlockersOnly = overrides.hasBlockersOnly !== undefined ? overrides.hasBlockersOnly : state.hasBlockersOnly
  const checksFailingOnly =
    overrides.checksFailingOnly !== undefined ? overrides.checksFailingOnly : state.checksFailingOnly
  const hasNotesOnly = overrides.hasNotesOnly !== undefined ? overrides.hasNotesOnly : state.hasNotesOnly

  if (activeOnly && TERMINAL_STATUSES.has(item.status)) return false
  if (statuses.size > 0 && !statuses.has(item.status)) return false
  if (project && item.project !== project) return false
  if (chain && item.chain !== chain) return false
  if (tag && !item.tags.includes(tag)) return false
  if (model && item.batch?.model !== model) return false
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
  return matchesTaskFilter(item, state, { activeOnly: false, statuses: new Set<TaskStatus>() }, nowMs)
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
  nowMs: number = Date.now(),
): TaskOverviewItem[] {
  return items
    .filter((item) => matchesTaskFilter(item, state, {}, nowMs))
    .sort((left, right) => compareTasks(left, right, state.sort))
}
