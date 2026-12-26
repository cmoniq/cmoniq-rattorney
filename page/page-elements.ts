import { byId, el } from "./element.js"
import { countActiveFilters, type FilterState } from "./filters.js"
import type { AnalyticsWindow, TaskFacetCount } from "./types.js"

/** Typed bindings to static page DOM elements in `index.html`. */
export interface PageElements {
  readonly metaEl: HTMLElement
  readonly viewButtons: readonly HTMLButtonElement[]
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
  readonly searchInput: HTMLInputElement
  readonly filtersToggleBtn: HTMLButtonElement
  readonly filterActiveCount: HTMLElement
  readonly clearFiltersBtn: HTMLButtonElement
  readonly filterDrawerBody: HTMLElement
  readonly filterGroupsEl: HTMLElement
  readonly projectSelect: HTMLSelectElement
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
    viewButtons: Array.from(document.querySelectorAll<HTMLButtonElement>("#view-switcher [data-view]")),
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
    searchInput: byId<HTMLInputElement>("search-input"),
    filtersToggleBtn: byId<HTMLButtonElement>("filters-toggle-btn"),
    filterActiveCount: byId("filter-active-count"),
    clearFiltersBtn: byId<HTMLButtonElement>("clear-filters-btn"),
    filterDrawerBody: byId("filter-drawer-body"),
    filterGroupsEl: byId("filter-groups"),
    projectSelect: byId<HTMLSelectElement>("project-select"),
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

/** Synchronize form inputs, filter badges, and active view buttons with current state. */
export function syncControlInputs(dom: PageElements, state: FilterState): void {
  dom.searchInput.value = state.query
  dom.updatedSelect.value = state.updatedWindow
  dom.sortSelect.value = state.sort
  dom.filtersToggleBtn.setAttribute("aria-expanded", String(state.filtersExpanded))
  dom.filterDrawerBody.hidden = !state.filtersExpanded
  const activeCount = countActiveFilters(state)
  dom.filterActiveCount.textContent = String(activeCount)
  dom.filterActiveCount.hidden = activeCount === 0
  dom.clearFiltersBtn.hidden = activeCount === 0
  const isListView = state.view === "tickets" || state.view === "board" || state.view === "table"
  const isWorkRecordView = state.view === "incidents" || state.view === "memories"
  dom.sortField.hidden = !isListView
  dom.modelField.hidden = state.view === "changes" || isWorkRecordView
  dom.updatedField.hidden = state.view === "changes" || isWorkRecordView
  dom.filterGroupsEl.hidden = isWorkRecordView
  for (const btn of dom.viewButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.view === state.view))
  }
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
