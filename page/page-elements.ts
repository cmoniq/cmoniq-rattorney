import { byId, el } from "./element.js"
import { countActiveFilters, type FilterState } from "./filters.js"
import { isProjectGroupingSupported } from "./project-groups.js"
import { effectiveGroupBy, isTagGroupingSupported } from "./tag-groups.js"
import type { GroupByMode, TaskFacetCount, ViewMode, WorkspaceId } from "./types.js"

export { analyticsQueryString, bindFilterInputListeners, renderEmptyOverviewState } from "./filter-bindings.js"

/** Map any view mode to its parent UC workspace. */
export function workspaceForView(view: ViewMode): WorkspaceId {
  switch (view) {
    case "overview":
      return "overview"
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

const SEARCH_PLACEHOLDERS: Readonly<Record<WorkspaceId, string>> = {
  overview: "Search title, t-ID, project, tag…",
  requests: "Filter live requests by session, title, tag, repo, IDE, or task (t-…)",
  tasks: "Search title, t-ID, project, tag…",
  delivery: "Filter chains, planned runs, or closed tasks by title, ID, project, or tag",
  incidents: "Search incidents by title, ID, tag, severity, evidence, or root cause",
  memories: "Search memories by title, tag, kind, date, or body",
}

/** Typed bindings to static page DOM elements in `index.html`. */
export interface PageElements {
  readonly metaEl: HTMLElement
  readonly workspaceButtons: readonly HTMLButtonElement[]
  readonly subnavEl: HTMLElement
  readonly subnavButtons: readonly HTMLButtonElement[]
  readonly overviewNavCount: HTMLElement
  readonly liveNavCount: HTMLElement
  readonly incidentsNavCount: HTMLElement
  readonly launchDockBtn: HTMLButtonElement
  readonly launchDockCount: HTMLElement
  readonly launchDockBar: HTMLElement
  readonly launchBackdrop: HTMLElement
  readonly launchSheet: HTMLElement
  readonly quotapusBtn: HTMLButtonElement
  readonly quotapusBtnDot: HTMLElement
  readonly quotapusBtnLabel: HTMLElement
  readonly quotapusBackdrop: HTMLElement
  readonly quotapusDrawer: HTMLElement
  readonly quotapusPanel: HTMLElement
  readonly quotapusHeadBadges: HTMLElement
  readonly quotapusTitle: HTMLElement
  readonly quotapusBody: HTMLElement
  readonly quotapusRefreshBtn: HTMLButtonElement
  readonly quotapusCloseBtn: HTMLButtonElement
  readonly syncMenuBtn: HTMLButtonElement
  readonly syncBtnDot: HTMLElement
  readonly syncBtnLabel: HTMLElement
  readonly syncPopover: HTMLElement
  readonly backendBtn: HTMLButtonElement
  readonly backendBtnDot: HTMLElement
  readonly backendBtnLabel: HTMLElement
  readonly backendPanel: HTMLElement
  readonly autoRefreshBtn: HTMLButtonElement
  readonly refreshBtn: HTMLButtonElement
  readonly errorBox: HTMLElement
  readonly errorDetail: HTMLElement
  readonly retryBtn: HTMLButtonElement
  readonly attentionBanner: HTMLElement
  readonly summaryEl: HTMLElement
  readonly filterPanel: HTMLElement
  readonly searchInput: HTMLInputElement
  readonly filterActions: HTMLElement
  readonly groupSwitcher: HTMLElement
  readonly groupButtons: readonly HTMLButtonElement[]
  readonly filtersToggleBtn: HTMLButtonElement
  readonly filterActiveCount: HTMLElement
  readonly clearFiltersBtn: HTMLButtonElement
  readonly filterDrawerBody: HTMLElement
  readonly filterGroupsEl: HTMLElement
  readonly projectField: HTMLElement
  readonly projectSelect: HTMLSelectElement
  readonly chainField: HTMLElement
  readonly chainSelect: HTMLSelectElement
  readonly tagField: HTMLElement
  readonly tagSelect: HTMLSelectElement
  readonly modelField: HTMLElement
  readonly modelSelect: HTMLSelectElement
  readonly hostField: HTMLElement
  readonly hostSelect: HTMLSelectElement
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
  readonly overviewView: HTMLElement
  readonly requestsView: HTMLElement
  readonly ticketsView: HTMLElement
  readonly ticketsToolbar: HTMLElement
  readonly ticketsScopeNote: HTMLElement
  readonly ticketsGroupActions: HTMLElement
  readonly ticketsGrid: HTMLElement
  readonly ticketsPager: HTMLElement
  readonly chainsView: HTMLElement
  readonly boardView: HTMLElement
  readonly boardGroupBar: HTMLElement
  readonly boardLanes: HTMLElement
  readonly boardFolds: HTMLElement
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
  readonly tableGroupActions: HTMLElement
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
    overviewNavCount: byId("overview-nav-count"),
    liveNavCount: byId("live-nav-count"),
    incidentsNavCount: byId("incidents-nav-count"),
    launchDockBtn: byId<HTMLButtonElement>("launch-dock-btn"),
    launchDockCount: byId("launch-dock-count"),
    launchDockBar: byId("launch-dock"),
    launchBackdrop: byId("launch-backdrop"),
    launchSheet: byId("launch-composer"),
    quotapusBtn: byId<HTMLButtonElement>("quotapus-btn"),
    quotapusBtnDot: byId("quotapus-btn-dot"),
    quotapusBtnLabel: byId("quotapus-btn-label"),
    quotapusBackdrop: byId("quotapus-backdrop"),
    quotapusDrawer: byId("quotapus-drawer"),
    quotapusPanel: byId("quotapus-drawer-panel"),
    quotapusHeadBadges: byId("quotapus-head-badges"),
    quotapusTitle: byId("quotapus-drawer-title"),
    quotapusBody: byId("quotapus-drawer-body"),
    quotapusRefreshBtn: byId<HTMLButtonElement>("quotapus-refresh-btn"),
    quotapusCloseBtn: byId<HTMLButtonElement>("quotapus-close-btn"),
    syncMenuBtn: byId<HTMLButtonElement>("sync-menu-btn"),
    syncBtnDot: byId("sync-btn-dot"),
    syncBtnLabel: byId("sync-btn-label"),
    syncPopover: byId("sync-popover"),
    backendBtn: byId<HTMLButtonElement>("backend-btn"),
    backendBtnDot: byId("backend-btn-dot"),
    backendBtnLabel: byId("backend-btn-label"),
    backendPanel: byId("backend-panel"),
    autoRefreshBtn: byId<HTMLButtonElement>("auto-refresh-btn"),
    refreshBtn: byId<HTMLButtonElement>("refresh-btn"),
    errorBox: byId("error-box"),
    errorDetail: byId("error-detail"),
    retryBtn: byId<HTMLButtonElement>("retry-btn"),
    attentionBanner: byId("attention-banner"),
    summaryEl: byId("summary"),
    filterPanel: byId("filter-panel"),
    searchInput: byId<HTMLInputElement>("search-input"),
    filterActions: byId("filter-actions"),
    groupSwitcher: byId("group-switcher"),
    groupButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("#group-switcher [data-group-by]")),
    filtersToggleBtn: byId<HTMLButtonElement>("filters-toggle-btn"),
    filterActiveCount: byId("filter-active-count"),
    clearFiltersBtn: byId<HTMLButtonElement>("clear-filters-btn"),
    filterDrawerBody: byId("filter-drawer-body"),
    filterGroupsEl: byId("filter-groups"),
    projectField: byId("project-field"),
    projectSelect: byId<HTMLSelectElement>("project-select"),
    chainField: byId("chain-field"),
    chainSelect: byId<HTMLSelectElement>("chain-select"),
    tagField: byId("tag-field"),
    tagSelect: byId<HTMLSelectElement>("tag-select"),
    modelField: byId("model-field"),
    modelSelect: byId<HTMLSelectElement>("model-select"),
    hostField: byId("host-field"),
    hostSelect: byId<HTMLSelectElement>("host-select"),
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
    overviewView: byId("overview-view"),
    requestsView: byId("requests-view"),
    ticketsView: byId("tickets-view"),
    ticketsToolbar: byId("tickets-toolbar"),
    ticketsScopeNote: byId("tickets-scope-note"),
    ticketsGroupActions: byId("tickets-group-actions"),
    ticketsGrid: byId("tickets-grid"),
    ticketsPager: byId("tickets-pager"),
    chainsView: byId("chains-view"),
    boardView: byId("board-view"),
    boardGroupBar: byId("board-group-bar"),
    boardLanes: byId("board-lanes"),
    boardFolds: byId("board-folds"),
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
    tableGroupActions: byId("table-group-actions"),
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

/** Populate the Host `<select>` with `All hosts`, `This host (<localHost>)`, and host facets (`SRQ-RAT-213`). */
export function syncHostOptions(
  select: HTMLSelectElement,
  hosts: readonly TaskFacetCount[],
  localHost: string | undefined,
  currentValue: string,
): void {
  select.replaceChildren()
  const allOpt = el("option", "", "All hosts")
  allOpt.value = ""
  select.appendChild(allOpt)

  const seen = new Set<string>()
  const normalizedLocal = localHost?.trim()
  if (normalizedLocal) {
    const localFacet = hosts.find((facet) => facet.name === normalizedLocal)
    const label = localFacet
      ? `This host (${normalizedLocal} · ${localFacet.count})`
      : `This host (${normalizedLocal})`
    const localOpt = el("option", "", label)
    localOpt.value = normalizedLocal
    select.appendChild(localOpt)
    seen.add(normalizedLocal)
  }

  for (const facet of hosts) {
    if (seen.has(facet.name)) continue
    seen.add(facet.name)
    const opt = el("option", "", `${facet.name} (${facet.count})`)
    opt.value = facet.name
    select.appendChild(opt)
  }

  if (currentValue && !seen.has(currentValue)) {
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

  // Top-level UC workspace tabs
  for (const btn of dom.workspaceButtons) {
    btn.setAttribute("aria-selected", String(btn.dataset.workspace === workspace))
  }

  // Sub-navigation toggles (shown inline for Tasks and Delivery workspaces)
  const hasSubnav = workspace === "tasks" || workspace === "delivery"
  dom.subnavEl.hidden = !hasSubnav
  for (const btn of dom.subnavButtons) {
    const belongs = btn.dataset.group === workspace
    btn.hidden = !belongs
    btn.setAttribute("aria-pressed", String(belongs && btn.dataset.subview === state.view))
  }

  // Overview stays free of the filter bar, summary strip, and banner (`SRQ-RAT-212`).
  dom.filterPanel.hidden = workspace === "overview"

  // Task summary strip and attention banner belong strictly to the Tasks workspace (`SRQ-RAT-212`).
  if (!isListView) {
    dom.summaryEl.hidden = true
    dom.attentionBanner.hidden = true
  }

  // Context-aware filter controls
  dom.projectField.hidden = workspace === "requests" || workspace === "memories"
  const supportsProjectGroup = isProjectGroupingSupported(state.view)
  const supportsTagGroup = isTagGroupingSupported(state.view)
  const activeGroup = effectiveGroupBy(state.view, state.groupBy)
  dom.groupSwitcher.hidden = !supportsProjectGroup && !supportsTagGroup
  for (const btn of dom.groupButtons) {
    const mode = (btn.dataset.groupBy ?? "") as GroupByMode
    if (mode === "project") btn.hidden = !supportsProjectGroup
    else if (mode === "tag") btn.hidden = !supportsTagGroup
    else btn.hidden = false
    btn.setAttribute("aria-pressed", String(activeGroup === mode))
  }
  dom.sortField.hidden = !isListView
  dom.filtersToggleBtn.hidden = !isTaskWorkspace

  const activeCount = countActiveFilters(state)
  dom.filterActiveCount.textContent = String(activeCount)
  dom.filterActiveCount.hidden = activeCount === 0
  const hasLocalFilter = Boolean(
    state.query ||
      ((workspace === "incidents" || workspace === "memories") && state.tag) ||
      (workspace === "incidents" && state.project),
  )
  dom.clearFiltersBtn.hidden = isTaskWorkspace ? activeCount === 0 : !hasLocalFilter

  const expanded = isTaskWorkspace && state.filtersExpanded
  dom.filtersToggleBtn.setAttribute("aria-expanded", String(expanded))
  dom.filterDrawerBody.hidden = !expanded
  dom.filterPanel.dataset.expanded = String(!isTaskWorkspace || state.filtersExpanded)
  dom.chainField.hidden = !isTaskWorkspace
  dom.tagField.hidden = !isTaskWorkspace || state.view === "changes"
  dom.modelField.hidden = !isTaskWorkspace || state.view === "changes"
  dom.hostField.hidden = !isTaskWorkspace || state.view === "changes"
  dom.updatedField.hidden = !isTaskWorkspace || state.view === "changes"
  dom.filterGroupsEl.hidden = !isTaskWorkspace
}
