import { createDetailDrawerController } from "./drawer-controller.js"
import {
  countActiveFilters,
  DEFAULT_VISIBLE_LIMIT,
  filterAndSortTasks,
  matchesSharedScopeFilters,
  readFilterStateFromUrl,
  resetFilters,
  writeFilterStateToUrl,
} from "./filters.js"
import { analyticsQueryString, bindPageElements, isTypingTarget, syncSelectOptions } from "./page-elements.js"
import { renderAnalyticsView } from "./render-analytics.js"
import { renderTaskBoard } from "./render-board.js"
import { renderClosedView } from "./render-closed.js"
import { renderPlannedView } from "./render-planned.js"
import { renderFilterGroups, renderSummaryStrip } from "./render-summary.js"
import { renderTaskTable } from "./render-table.js"
import { renderPaginationBar, renderTicketsGrid } from "./render-tickets-view.js"
import { startTheme } from "./theme.js"
import type {
  SortMode,
  TaskAnalyticsResponse,
  TaskOverviewResponse,
  UpdatedWindow,
  ViewMode,
} from "./types.js"

const AUTO_REFRESH_MS = 15_000

function boot(): void {
  startTheme()
  const dom = bindPageElements()
  const state = readFilterStateFromUrl(window.location.search)

  let lastOverview: TaskOverviewResponse | null = null
  let lastAnalytics: TaskAnalyticsResponse | null = null
  let lastAnalyticsQuery = ""
  let analyticsLoading = false
  let analyticsError: string | null = null
  let analyticsReqSeq = 0
  let autoRefreshEnabled = true

  const syncControlInputs = (): void => {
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
    dom.sortField.hidden = !isListView
    dom.modelField.hidden = state.view === "changes"
    dom.updatedField.hidden = state.view === "changes"
    for (const btn of dom.viewButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.view === state.view))
    }
  }

  const drawer = createDetailDrawerController(dom, state, () => {
    writeFilterStateToUrl(state)
    renderOverview()
  })

  const renderChangesSection = (): void => {
    renderAnalyticsView(
      dom.changesView,
      lastAnalytics,
      state.analyticsDays,
      state.query,
      analyticsLoading,
      analyticsError,
      {
        onChangeWindow: (win) => {
          state.analyticsDays = win
          writeFilterStateToUrl(state)
          void fetchAnalytics(true)
        },
        onSelectTask: (id) => void drawer.open(id),
      },
    )
  }

  const fetchAnalytics = async (force = false): Promise<void> => {
    const qs = analyticsQueryString(state)
    if (!force && qs === lastAnalyticsQuery && lastAnalytics && !analyticsError) return
    lastAnalyticsQuery = qs
    analyticsLoading = true
    analyticsError = null
    if (state.view === "changes") renderChangesSection()

    const seq = ++analyticsReqSeq
    try {
      const res = await fetch(`/api/analytics?${qs}`, { cache: "no-store" })
      if (seq !== analyticsReqSeq) return
      const payload = (await res.json()) as TaskAnalyticsResponse & { detail?: string; recovery?: string }
      if (!res.ok) {
        throw new Error([payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "))
      }
      lastAnalytics = payload
      analyticsError = null
    } catch (err) {
      if (seq !== analyticsReqSeq) return
      analyticsError = err instanceof Error ? err.message : String(err)
    } finally {
      if (seq === analyticsReqSeq) {
        analyticsLoading = false
        if (state.view === "changes") renderChangesSection()
      }
    }
  }

  const hideAllViews = (): void => {
    dom.emptyState.hidden = true
    dom.ticketsView.hidden = true
    dom.boardView.hidden = true
    dom.plannedView.hidden = true
    dom.closedView.hidden = true
    dom.changesView.hidden = true
    dom.tableView.hidden = true
  }

  const setView = (mode: ViewMode): void => {
    state.view = mode
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    writeFilterStateToUrl(state)
    renderOverview()
    if (mode === "changes") void fetchAnalytics()
  }

  const clearAllFilters = (): void => {
    const auditChanged = state.includeAuditPlans
    resetFilters(state)
    state.includeAuditPlans = false
    state.closedStatusFilter = ""
    writeFilterStateToUrl(state)
    if (auditChanged) {
      void fetchOverview()
    } else {
      renderOverview()
      if (state.view === "changes") void fetchAnalytics(true)
    }
  }

  const renderOverview = (): void => {
    syncControlInputs()
    if (!lastOverview) return

    dom.loadingState.hidden = true
    renderSummaryStrip(dom.summaryEl, lastOverview.counts, state, {
      onChange: () => {
        writeFilterStateToUrl(state)
        renderOverview()
      },
      onSwitchView: (mode) => setView(mode),
    })
    renderFilterGroups(dom.filterGroupsEl, lastOverview.tasks, lastOverview.counts, state, {
      onChange: () => {
        writeFilterStateToUrl(state)
        renderOverview()
      },
      onSwitchView: (mode) => setView(mode),
      onToggleAuditPlans: () => {
        state.includeAuditPlans = !state.includeAuditPlans
        state.visibleLimit = DEFAULT_VISIBLE_LIMIT
        writeFilterStateToUrl(state)
        void fetchOverview()
      },
    })

    syncSelectOptions(dom.projectSelect, "All projects", lastOverview.projects, state.project)
    syncSelectOptions(dom.chainSelect, "All chains", lastOverview.chains, state.chain)
    syncSelectOptions(dom.modelSelect, "All models", lastOverview.models, state.model)

    hideAllViews()

    if (state.view === "changes") {
      dom.changesView.hidden = false
      renderChangesSection()
      void fetchAnalytics()
      return
    }

    if (state.view === "planned") {
      dom.plannedView.hidden = false
      const scoped = lastOverview.tasks.filter((item) => matchesSharedScopeFilters(item, state))
      renderPlannedView(dom.plannedView, scoped, state.selectedTaskId, (id) => void drawer.open(id))
      return
    }

    if (state.view === "closed") {
      dom.closedView.hidden = false
      const scoped = lastOverview.tasks.filter((item) => matchesSharedScopeFilters(item, state))
      renderClosedView(dom.closedView, scoped, state, {
        onSelectTask: (id) => void drawer.open(id),
        onChange: () => renderOverview(),
      })
      return
    }

    const matching = filterAndSortTasks(lastOverview.tasks, state)
    const scopeText = [
      state.activeOnly ? "Active only" : "All statuses",
      lastOverview.counts.auditPlansHidden > 0
        ? `${lastOverview.counts.auditPlansHidden} audit-plans hidden`
        : "All chains",
    ].join(" · ")
    dom.ticketsCount.textContent = String(matching.length)
    dom.ticketsScopeNote.textContent = scopeText
    dom.tableCount.textContent = String(matching.length)
    dom.tableScopeNote.textContent = scopeText

    if (matching.length === 0) {
      dom.emptyState.hidden = false
      if (lastOverview.counts.total === 0) {
        dom.emptyTitle.textContent = "No tasks stored yet"
        dom.emptyDetail.textContent =
          lastOverview.counts.auditPlansHidden > 0
            ? `${lastOverview.counts.auditPlansHidden} audit-plans task(s) are hidden by default. Enable "Include audit-plans" to inspect them.`
            : "Create a task with `rattorney task create` to see it here."
        dom.emptyResetBtn.hidden = true
        dom.emptyShowAllBtn.hidden = true
      } else {
        dom.emptyTitle.textContent = "No tasks match these filters"
        dom.emptyDetail.textContent =
          state.activeOnly && lastOverview.counts.terminal > 0
            ? `${lastOverview.counts.terminal} closed tasks are hidden by Active only. Clear filters or include closed tasks.`
            : "Adjust or clear your active filters to see matching tasks."
        dom.emptyResetBtn.hidden = countActiveFilters(state) === 0
        dom.emptyShowAllBtn.hidden = !state.activeOnly || lastOverview.counts.terminal === 0
      }
      return
    }

    if (state.view === "table") {
      dom.tableView.hidden = false
      const visible = matching.slice(0, state.visibleLimit)
      renderTaskTable(dom.tableBody, visible, state.selectedTaskId, (id) => void drawer.open(id))
      renderPaginationBar(dom.tablePager, visible.length, matching.length, "tasks", state, () => renderOverview())
    } else if (state.view === "board") {
      dom.boardView.hidden = false
      renderTaskBoard(dom.boardLanes, dom.terminalFold, dom.terminalSummary, dom.terminalGrid, matching, state, (id) => {
        void drawer.open(id)
      })
    } else {
      dom.ticketsView.hidden = false
      renderTicketsGrid(dom.ticketsGrid, dom.ticketsPager, matching, state, {
        onSelectTask: (id) => void drawer.open(id),
        onChange: () => renderOverview(),
      })
    }
  }

  const fetchOverview = async (): Promise<void> => {
    dom.refreshBtn.disabled = true
    try {
      const qs = state.includeAuditPlans ? "?includeAuditPlans=1" : ""
      const res = await fetch(`/api/tasks${qs}`, { cache: "no-store" })
      const payload = (await res.json()) as TaskOverviewResponse & { detail?: string; recovery?: string }
      if (!res.ok) {
        throw new Error([payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "))
      }
      lastOverview = payload
      dom.errorBox.hidden = true
      const ts = new Date(payload.generatedAt).toLocaleTimeString()
      dom.metaEl.textContent = `${payload.counts.active} active · ${payload.counts.ready} ready · ${payload.counts.terminal} closed · ${ts}`
      renderOverview()
      if (state.view === "changes") void fetchAnalytics(true)
      if (state.selectedTaskId && !drawer.isOpen()) {
        void drawer.open(state.selectedTaskId, false)
      }
    } catch (err) {
      dom.loadingState.hidden = true
      dom.errorBox.hidden = false
      const message = err instanceof Error ? err.message : String(err)
      dom.errorDetail.textContent = message
      dom.metaEl.textContent = `Refresh failed: ${message}`
    } finally {
      dom.refreshBtn.disabled = false
    }
  }

  for (const btn of dom.viewButtons) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.view as ViewMode | undefined
      if (mode) setView(mode)
    })
  }

  dom.refreshBtn.addEventListener("click", () => void fetchOverview())
  dom.retryBtn.addEventListener("click", () => void fetchOverview())
  dom.autoRefreshBtn.addEventListener("click", () => {
    autoRefreshEnabled = !autoRefreshEnabled
    dom.autoRefreshBtn.setAttribute("aria-checked", String(autoRefreshEnabled))
  })
  dom.filtersToggleBtn.addEventListener("click", () => {
    state.filtersExpanded = !state.filtersExpanded
    syncControlInputs()
  })
  dom.clearFiltersBtn.addEventListener("click", clearAllFilters)
  dom.emptyResetBtn.addEventListener("click", clearAllFilters)
  dom.emptyShowAllBtn.addEventListener("click", () => {
    state.activeOnly = false
    writeFilterStateToUrl(state)
    renderOverview()
  })

  const onFilterInputChange = (reloadAnalytics = false): void => {
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    writeFilterStateToUrl(state)
    renderOverview()
    if (reloadAnalytics && state.view === "changes") void fetchAnalytics(true)
  }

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

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drawer.isOpen()) {
      event.preventDefault()
      drawer.close()
      return
    }
    if (isTypingTarget(event.target)) return
    if (event.key === "/") {
      event.preventDefault()
      dom.searchInput.focus()
    } else if (event.key === "r" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      void fetchOverview()
    }
  })

  void fetchOverview()
  window.setInterval(() => {
    if (autoRefreshEnabled && !document.hidden) void fetchOverview()
  }, AUTO_REFRESH_MS)
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true })
} else {
  boot()
}
