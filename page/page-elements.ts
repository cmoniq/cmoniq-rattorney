import { byId, el } from "./element.js"
import { countActiveFilters, type FilterState } from "./filters.js"
import type {
  AnalyticsWindow,
  SortMode,
  TaskFacetCount,
  TaskOverviewCounts,
  UpdatedWindow,
  ViewMode,
  WorkspaceId,
} from "./types.js"

/** Map any view mode to its parent UC workspace. */
export function workspaceForView(view: ViewMode): WorkspaceId {
  switch (view) {
    case "requests":
      return "requests"
    case "tickets":
    case "board":
    case "table":
      return "tasks"
    case "chains":
    case "planned":
    case "closed":
    case "changes":
      return "delivery"
    case "incidents":
      return "incidents"
    case "memories":
      return "memories"
  }
}

const WORKSPACE_HINTS: Readonly<Record<WorkspaceId, string>> = {
  requests: "Live radar of active agent sessions, in-flight requests, and items awaiting your input.",
  tasks: "Triage ready, ongoing, and blocked work — queue tasks directly into the Launch Composer.",
  delivery: "Track dependency chains, scheduled batch windows, completed deliveries, and flow analytics.",
  incidents: "Triage operational incidents, root causes, and linked remediation tasks.",
  memories: "Browse durable rules, architectural decisions, and superseded knowledge lineage.",
}

const SEARCH_PLACEHOLDERS: Readonly<Record<WorkspaceId, string>> = {
  requests: "Filter live requests by session, title, branch, IDE, or task (t-…)",
  tasks: "Title, short ID (t-…), project, chain, model, branch",
  delivery: "Filter chains, planned runs, or closed tasks by title, ID, project, or branch",
  incidents: "Search incidents by title, ID, severity, evidence, or root cause",
  memories: "Search memories by title, tag, kind, date, or body",
}

/** Typed bindings to static page DOM elements in `index.html`. */
export interface PageElements {
  readonly metaEl: HTMLElement
  readonly workspaceButtons: readonly HTMLButtonElement[]
  readonly subnavEl: HTMLElement
  readonly subnavButtons: readonly HTMLButtonElement[]
  readonly subnavHint: HTMLElement
  readonly liveNavCount: HTMLElement
  readonly incidentsNavCount: HTMLElement
  readonly launchDockBtn: HTMLButtonElement
  readonly launchDockCount: HTMLElement
  readonly launchDockBar: HTMLElement
  readonly launchBackdrop: HTMLElement
  readonly launchSheet: HTMLElement
  readonly backendBtn: HTMLButtonElement
  readonly backendBtnDot: HTMLElement
  readonly backendBtnLabel: HTMLElement
  readonly backendPanel: HTMLElement
  readonly autoRefreshBtn: HTMLButtonElement
  readonly refreshBtn: HTMLButtonElement
  readonly errorBox: HTMLElement
  readonly errorDetail: HTMLElement
  readonly retryBtn: HTMLButtonElement
  readonly summaryEl: HTMLElement
  readonly filterPanel: HTMLElement
  readonly searchInput: HTMLInputElement
  readonly filterActions: HTMLElement
  readonly filtersToggleBtn: HTMLButtonElement
  readonly filterActiveCount: HTMLElement
  readonly clearFiltersBtn: HTMLButtonElement
  readonly filterDrawerBody: HTMLElement
  readonly filterGroupsEl: HTMLElement
  readonly projectField: HTMLElement
  readonly projectSelect: HTMLSelectElement
  readonly chainField: HTMLElement
  readonly chainSelect: HTMLSelectElement
  readonly modelField: HTMLElement
  readonly modelSelect: HTMLSelectElement
  readonly updatedField: HTMLElement
  readonly updatedSelect: HTMLSelectElement
  readonly sortField: HTMLElement
  readonly sortSelect: HTMLSelectElement
  readonly loadingState: HTMLElement
  readonly emptyState: HTMLElement
  readonly emptyTitle: HTMLElement
  readonly emptyDetail: HTMLElement
  readonly emptyResetBtn: HTMLButtonElement
  readonly emptyShowAllBtn: HTMLButtonElement
  readonly requestsView: HTMLElement
  readonly ticketsView: HTMLElement
  readonly ticketsCount: HTMLElement
  readonly ticketsScopeNote: HTMLElement
  readonly ticketsGrid: HTMLElement
  readonly ticketsPager: HTMLElement
  readonly chainsView: HTMLElement
  readonly boardView: HTMLElement
  readonly boardLanes: HTMLElement
  readonly terminalFold: HTMLDetailsElement
  readonly terminalSummary: HTMLElement
  readonly terminalGrid: HTMLElement
  readonly plannedView: HTMLElement
  readonly closedView: HTMLElement
  readonly changesView: HTMLElement
  readonly incidentsView: HTMLElement
  readonly memoriesView: HTMLElement
  readonly tableView: HTMLElement
  readonly tableScopeNote: HTMLElement
  readonly tableCount: HTMLElement
  readonly tableBody: HTMLElement
  readonly tablePager: HTMLElement
  readonly detailBackdrop: HTMLElement
  readonly detailDrawer: HTMLElement
  readonly drawerHeadBadges: HTMLElement
  readonly drawerTitle: HTMLElement
  readonly drawerBody: HTMLElement
  readonly drawerCloseBtn: HTMLButtonElement
  readonly toastEl: HTMLElement
}

/** Resolve all required elements in `index.html`, failing fast on markup drift. */
export function bindPageElements(): PageElements {
  return {
    metaEl: byId("meta"),
    workspaceButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("#workspace-switcher [data-workspace]")),
    subnavEl: byId("workspace-subnav"),
    subnavButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("#subnav-switcher [data-subview]")),
    subnavHint: byId("workspace-subnav-hint"),
    liveNavCount: byId("live-nav-count"),
    incidentsNavCount: byId("incidents-nav-count"),
    launchDockBtn: byId<HTMLButtonElement>("launch-dock-btn"),
    launchDockCount: byId("launch-dock-count"),
    launchDockBar: byId("launch-dock"),
    launchBackdrop: byId("launch-backdrop"),
    launchSheet: byId("launch-composer"),
    backendBtn: byId<HTMLButtonElement>("backend-btn"),
    backendBtnDot: byId("backend-btn-dot"),
    backendBtnLabel: byId("backend-btn-label"),
    backendPanel: byId("backend-panel"),
    autoRefreshBtn: byId<HTMLButtonElement>("auto-refresh-btn"),
    refreshBtn: byId<HTMLButtonElement>("refresh-btn"),
    errorBox: byId("error-box"),
    errorDetail: byId("error-detail"),
    retryBtn: byId<HTMLButtonElement>("retry-btn"),
    summaryEl: byId("summary"),
    filterPanel: byId("filter-panel"),
    searchInput: byId<HTMLInputElement>("search-input"),
    filterActions: byId("filter-actions"),
    filtersToggleBtn: byId<HTMLButtonElement>("filters-toggle-btn"),
    filterActiveCount: byId("filter-active-count"),
    clearFiltersBtn: byId<HTMLButtonElement>("clear-filters-btn"),
    filterDrawerBody: byId("filter-drawer-body"),
    filterGroupsEl: byId("filter-groups"),
    projectField: byId("project-field"),
    projectSelect: byId<HTMLSelectElement>("project-select"),
    chainField: byId("chain-field"),
    chainSelect: byId<HTMLSelectElement>("chain-select"),
    modelField: byId("model-field"),
    modelSelect: byId<HTMLSelectElement>("model-select"),
    updatedField: byId("updated-field"),
    updatedSelect: byId<HTMLSelectElement>("updated-select"),
    sortField: byId("sort-field"),
    sortSelect: byId<HTMLSelectElement>("sort-select"),
    loadingState: byId("loading-state"),
    emptyState: byId("empty-state"),
    emptyTitle: byId("empty-title"),
    emptyDetail: byId("empty-detail"),
    emptyResetBtn: byId<HTMLButtonElement>("empty-reset-btn"),
    emptyShowAllBtn: byId<HTMLButtonElement>("empty-show-all-btn"),
    requestsView: byId("requests-view"),
    ticketsView: byId("tickets-view"),
    ticketsCount: byId("tickets-count"),
    ticketsScopeNote: byId("tickets-scope-note"),
    ticketsGrid: byId("tickets-grid"),
    ticketsPager: byId("tickets-pager"),
    chainsView: byId("chains-view"),
    boardView: byId("board-view"),
    boardLanes: byId("board-lanes"),
    terminalFold: byId<HTMLDetailsElement>("terminal-fold"),
    terminalSummary: byId("terminal-summary"),
    terminalGrid: byId("terminal-grid"),
    plannedView: byId("planned-view"),
    closedView: byId("closed-view"),
    changesView: byId("changes-view"),
    incidentsView: byId("incidents-view"),
    memoriesView: byId("memories-view"),
    tableView: byId("table-view"),
    tableScopeNote: byId("table-scope-note"),
    tableCount: byId("table-count"),
    tableBody: byId("table-body"),
    tablePager: byId("table-pager"),
    detailBackdrop: byId("detail-backdrop"),
    detailDrawer: byId("detail-drawer"),
    drawerHeadBadges: byId("drawer-head-badges"),
    drawerTitle: byId("drawer-title"),
    drawerBody: byId("drawer-body"),
    drawerCloseBtn: byId<HTMLButtonElement>("drawer-close-btn"),
    toastEl: byId("toast"),
  }
}

/** Populate a `<select>` with facet options while preserving an explicit selection. */
export function syncSelectOptions(
  select: HTMLSelectElement,
  placeholder: string,
  facets: readonly TaskFacetCount[],
  currentValue: string,
): void {
  select.replaceChildren()
  const allOpt = el("option", "", placeholder)
  allOpt.value = ""
  select.appendChild(allOpt)
  for (const facet of facets) {
    const opt = el("option", "", `${facet.name} (${facet.count})`)
    opt.value = facet.name
    select.appendChild(opt)
  }
  if (currentValue && !facets.some((facet) => facet.name === currentValue)) {
    const customOpt = el("option", "", `${currentValue} (0)`)
    customOpt.value = currentValue
    select.appendChild(customOpt)
  }
  select.value = currentValue
}

/** Whether keyboard shortcuts should yield to an active form control. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
}

/** Synchronize form inputs, workspace sub-navigation, KPI visibility, and filter controls with current state. */
export function syncControlInputs(dom: PageElements, state: FilterState): void {
  const workspace = workspaceForView(state.view)
  const isTaskWorkspace = workspace === "tasks" || workspace === "delivery"
  const isListView = workspace === "tasks"

  dom.searchInput.value = state.query
  dom.searchInput.placeholder = SEARCH_PLACEHOLDERS[workspace]
  dom.updatedSelect.value = state.updatedWindow
  dom.sortSelect.value = state.sort

  // Top-level UC workspace buttons
  for (const btn of dom.workspaceButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.workspace === workspace))
  }

  // Sub-navigation bar (shown for Tasks and Delivery workspaces)
  const hasSubnav = workspace === "tasks" || workspace === "delivery"
  dom.subnavEl.hidden = !hasSubnav
  dom.subnavHint.textContent = WORKSPACE_HINTS[workspace]
  for (const btn of dom.subnavButtons) {
    const belongs = btn.dataset.group === workspace
    btn.hidden = !belongs
    btn.setAttribute("aria-pressed", String(belongs && btn.dataset.subview === state.view))
  }

  // Task KPI strip only appears on Task & Delivery workspaces (no duplicate KPI strips on Live/Incidents/Memories)
  dom.summaryEl.hidden = !isTaskWorkspace

  // Context-aware filter controls
  dom.projectField.hidden = workspace === "requests" || workspace === "memories"
  dom.sortField.hidden = !isListView
  dom.filtersToggleBtn.hidden = !isTaskWorkspace

  const activeCount = countActiveFilters(state)
  dom.filterActiveCount.textContent = String(activeCount)
  dom.filterActiveCount.hidden = activeCount === 0
  const hasLocalSearchOrProject = Boolean(state.query || (workspace === "incidents" && state.project))
  dom.clearFiltersBtn.hidden = isTaskWorkspace ? activeCount === 0 : !hasLocalSearchOrProject

  dom.filtersToggleBtn.setAttribute("aria-expanded", String(isTaskWorkspace && state.filtersExpanded))
  dom.filterDrawerBody.hidden = !isTaskWorkspace || !state.filtersExpanded
  dom.chainField.hidden = !isTaskWorkspace
  dom.modelField.hidden = !isTaskWorkspace || state.view === "changes"
  dom.updatedField.hidden = !isTaskWorkspace || state.view === "changes"
  dom.filterGroupsEl.hidden = !isTaskWorkspace
}

/** Build the query string for `GET /api/analytics`. */
export function analyticsQueryString(state: {
  analyticsDays: AnalyticsWindow
  project: string
  chain: string
  includeAuditPlans: boolean
}): string {
  const params = new URLSearchParams()
  params.set("days", state.analyticsDays)
  if (state.project) params.set("project", state.project)
  if (state.chain) params.set("chain", state.chain)
  if (state.includeAuditPlans) params.set("includeAuditPlans", "1")
  return params.toString()
}

/** Wire search, select, and sort controls to filter state mutations. */
export function bindFilterInputListeners(
  dom: PageElements,
  state: FilterState,
  onFilterInputChange: (reloadAnalytics?: boolean) => void,
): void {
  dom.searchInput.addEventListener("input", () => {
    state.query = dom.searchInput.value
    onFilterInputChange()
  })
  dom.projectSelect.addEventListener("change", () => {
    state.project = dom.projectSelect.value
    onFilterInputChange(true)
  })
  dom.chainSelect.addEventListener("change", () => {
    state.chain = dom.chainSelect.value
    onFilterInputChange(true)
  })
  dom.modelSelect.addEventListener("change", () => {
    state.model = dom.modelSelect.value
    onFilterInputChange()
  })
  dom.updatedSelect.addEventListener("change", () => {
    state.updatedWindow = dom.updatedSelect.value as UpdatedWindow
    onFilterInputChange()
  })
  dom.sortSelect.addEventListener("change", () => {
    state.sort = dom.sortSelect.value as SortMode
    onFilterInputChange()
  })
}

/** Populate the shared empty-state card when no tasks match the active filters. */
export function renderEmptyOverviewState(dom: PageElements, state: FilterState, counts: TaskOverviewCounts): void {
  dom.emptyState.hidden = false
  if (counts.total === 0) {
    dom.emptyTitle.textContent = "No tasks stored yet"
    dom.emptyDetail.textContent =
      counts.auditPlansHidden > 0
        ? `${counts.auditPlansHidden} audit-plans task(s) are hidden by default. Enable "Include audit-plans" to inspect them.`
        : "Create a task with `rattorney task create` to see it here."
    dom.emptyResetBtn.hidden = true
    dom.emptyShowAllBtn.hidden = true
    return
  }
  dom.emptyTitle.textContent = "No tasks match these filters"
  dom.emptyDetail.textContent =
    state.activeOnly && counts.terminal > 0
      ? `${counts.terminal} closed tasks are hidden by Active only. Clear filters or include closed tasks.`
      : "Adjust or clear your active filters to see matching tasks."
  dom.emptyResetBtn.hidden = countActiveFilters(state) === 0
  dom.emptyShowAllBtn.hidden = !state.activeOnly || counts.terminal === 0
}
