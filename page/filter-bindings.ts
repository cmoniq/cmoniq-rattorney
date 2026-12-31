import { el } from "./element.js"
import { countActiveFilters, type FilterState } from "./filters.js"
import type { PageElements } from "./page-elements.js"
import type { AnalyticsWindow, GroupByMode, SortMode, TaskOverviewCounts, UpdatedWindow } from "./types.js"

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

/** Wire search, select, sort, and grouping controls to filter state mutations. */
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
  dom.tagSelect.addEventListener("change", () => {
    state.tag = dom.tagSelect.value
    onFilterInputChange()
  })
  dom.modelSelect.addEventListener("change", () => {
    state.model = dom.modelSelect.value
    onFilterInputChange()
  })
  dom.hostSelect.addEventListener("change", () => {
    state.host = dom.hostSelect.value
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
  for (const btn of dom.groupButtons) {
    btn.addEventListener("click", () => {
      const mode = (btn.dataset.groupBy ?? "") as GroupByMode
      state.groupBy = mode
      onFilterInputChange()
    })
  }
}

/** Populate the shared empty-state card when no tasks match the active filters. */
export function renderEmptyOverviewState(dom: PageElements, state: FilterState, counts: TaskOverviewCounts): void {
  dom.emptyState.hidden = false
  if (counts.total === 0) {
    dom.emptyTitle.textContent = "No tasks stored yet"
    if (counts.auditPlansHidden > 0) {
      dom.emptyDetail.textContent = `${counts.auditPlansHidden} audit-plans task(s) are hidden by default. Enable "Include audit-plans" to inspect them.`
    } else {
      dom.emptyDetail.replaceChildren(
        document.createTextNode("Create a task with "),
        el("code", "", "rattorney task create"),
        document.createTextNode(" to see it here."),
      )
    }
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
