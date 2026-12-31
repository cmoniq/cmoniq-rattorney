import { EMBED_PANE_VALUE, NARROW_CARDS_BREAKPOINT_PX, syncOpenFullLink } from "./embed-and-deep-link.js"
import { isTerminalTaskStatus } from "./task-filter-match.js"
import type {
  AnalyticsWindow,
  BatchFilterMode,
  ChainFilterMode,
  ClaimFilterMode,
  EffectiveTaskStatus,
  GroupByMode,
  HandoffFilterMode,
  SortMode,
  TaskStatus,
  UpdatedWindow,
  ViewMode,
} from "./types.js"
export {
  effectiveStatusOf,
  filterAndSortTasks,
  isTerminalTaskStatus,
  matchesSharedScopeFilters,
  matchesTaskFilter,
} from "./task-filter-match.js"

const CLOSED_OTHER_STATUSES: readonly TaskStatus[] = ["declined", "dropped", "superseded"]

const VALID_EFFECTIVE_STATUSES = new Set<EffectiveTaskStatus>([
  "blocked",
  "ongoing",
  "open",
  "waiting",
  "backlog",
  "closed",
])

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
  host: string
  handoffTo: HandoffFilterMode
  excludeHumanHandoff: boolean
  updatedWindow: UpdatedWindow
  query: string
  statuses: Set<TaskStatus>
  effectiveStatuses: Set<EffectiveTaskStatus>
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

const VALID_VIEWS = new Set<ViewMode>(["overview", "requests", "tickets", "chains", "board", "planned", "closed", "changes", "table", "incidents", "memories"])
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

const TASK_FILTER_URL_KEYS: readonly string[] = [
  "q",
  "project",
  "chain",
  "tag",
  "model",
  "host",
  "handoffTo",
  "handoff_to",
  "status",
  "effective",
  "ready",
  "batch",
  "claimed",
  "scope",
  "group",
  "sort",
  "updated",
  "blockers",
  "failing",
  "notes",
  "audit",
]

/** Parse initial filter state from the current browser query string (defaults to overview unless task filters are in the URL). */
export function readFilterStateFromUrl(
  search: string,
  options?: { readonly viewportWidth?: number },
): FilterState {
  const params = new URLSearchParams(search)
  const rawView = params.get("view") as ViewMode | null
  const hasExplicitTaskFilter = TASK_FILTER_URL_KEYS.some((key) => {
    const val = params.get(key)
    return val !== null && val.trim() !== ""
  })
  let view: ViewMode =
    rawView && VALID_VIEWS.has(rawView)
      ? rawView
      : hasExplicitTaskFilter
        ? "tickets"
        : "overview"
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

  const effectiveStatuses = new Set<EffectiveTaskStatus>()
  const rawEffective = params.get("effective")
  if (rawEffective) {
    for (const entry of rawEffective.split(",")) {
      const value = entry.trim() as EffectiveTaskStatus
      if (VALID_EFFECTIVE_STATUSES.has(value)) effectiveStatuses.add(value)
    }
  }

  const selectsTerminal =
    [...statuses].some((status) => isTerminalTaskStatus(status)) || effectiveStatuses.has("closed")
  const scopeParam = params.get("scope")
  const activeOnly = selectsTerminal ? false : scopeParam !== "all"

  const rawBatch = params.get("batch")
  const batchMode: BatchFilterMode =
    rawBatch === "1" || rawBatch === "batch" ? "batch" : rawBatch === "manual" ? "manual" : ""
  const rawClaim = params.get("claimed")
  const claimMode: ClaimFilterMode =
    rawClaim === "1" || rawClaim === "claimed" ? "claimed" : rawClaim === "unclaimed" ? "unclaimed" : ""
  const rawHandoffTo = (params.get("handoffTo") ?? params.get("handoff_to") ?? "").trim()
  const handoffTo: HandoffFilterMode =
    rawHandoffTo === "human" || rawHandoffTo === "agent" || rawHandoffTo === "any" ? rawHandoffTo : ""
  const host = params.get("host")?.trim() ?? ""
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
      host ||
      handoffTo ||
      updatedWindow ||
      statuses.size > 0 ||
      effectiveStatuses.size > 0 ||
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
    host,
    handoffTo,
    excludeHumanHandoff: false,
    updatedWindow,
    query: params.get("q")?.trim() ?? "",
    statuses,
    effectiveStatuses,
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
  if (state.view !== "overview") params.set("view", state.view)
  if (state.sort !== "status") params.set("sort", state.sort)
  if (state.groupBy === "project" || state.groupBy === "tag") params.set("group", state.groupBy)
  if (!state.activeOnly) params.set("scope", "all")
  if (state.project) params.set("project", state.project)
  if (state.chain) params.set("chain", state.chain)
  if (state.tag) params.set("tag", state.tag)
  if (state.model) params.set("model", state.model)
  if (state.host) params.set("host", state.host)
  if (state.handoffTo) params.set("handoffTo", state.handoffTo)
  if (state.updatedWindow) params.set("updated", state.updatedWindow)
  if (state.query) params.set("q", state.query)
  if (state.statuses.size > 0) params.set("status", [...state.statuses].join(","))
  if (state.effectiveStatuses.size > 0) params.set("effective", [...state.effectiveStatuses].join(","))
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
  if (state.host) n += 1
  if (state.handoffTo) n += 1
  if (state.excludeHumanHandoff) n += 1
  if (state.updatedWindow) n += 1
  if (state.query) n += 1
  if (state.statuses.size > 0) n += 1
  if (state.effectiveStatuses.size > 0) n += 1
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
  state.host = ""
  state.handoffTo = ""
  state.excludeHumanHandoff = false
  state.updatedWindow = ""
  state.query = ""
  state.statuses.clear()
  state.effectiveStatuses.clear()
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
