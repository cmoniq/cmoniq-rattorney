import { byId, el } from "./element.js"
import {
  filterAndSortTasks,
  hasActiveFilters,
  readFilterStateFromUrl,
  resetFilters,
  writeFilterStateToUrl,
} from "./filters.js"
import { renderTaskBoard } from "./render-board.js"
import { renderTaskDetailDrawer } from "./render-drawer.js"
import { renderFilterChips, renderSummaryStrip } from "./render-summary.js"
import { renderTaskTable } from "./render-table.js"
import { startTheme } from "./theme.js"
import type { SortMode, TaskDetailResponse, TaskFacetCount, TaskOverviewResponse, ViewMode } from "./types.js"

const AUTO_REFRESH_MS = 15_000

function syncSelectOptions(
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

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
}

function boot(): void {
  startTheme()

  const metaEl = byId("meta")
  const viewTableBtn = byId<HTMLButtonElement>("view-table-btn")
  const viewBoardBtn = byId<HTMLButtonElement>("view-board-btn")
  const autoRefreshBtn = byId<HTMLButtonElement>("auto-refresh-btn")
  const refreshBtn = byId<HTMLButtonElement>("refresh-btn")
  const errorBox = byId("error-box")
  const errorDetail = byId("error-detail")
  const retryBtn = byId<HTMLButtonElement>("retry-btn")
  const summaryEl = byId("summary")
  const searchInput = byId<HTMLInputElement>("search-input")
  const projectSelect = byId<HTMLSelectElement>("project-select")
  const chainSelect = byId<HTMLSelectElement>("chain-select")
  const sortSelect = byId<HTMLSelectElement>("sort-select")
  const filterChipsEl = byId("filter-chips")
  const loadingState = byId("loading-state")
  const emptyState = byId("empty-state")
  const emptyTitle = byId("empty-title")
  const emptyDetail = byId("empty-detail")
  const emptyResetBtn = byId<HTMLButtonElement>("empty-reset-btn")
  const tableView = byId("table-view")
  const tableScopeNote = byId("table-scope-note")
  const tableCount = byId("table-count")
  const tableBody = byId("table-body")
  const boardView = byId("board-view")
  const boardLanes = byId("board-lanes")
  const terminalFold = byId<HTMLDetailsElement>("terminal-fold")
  const terminalSummary = byId("terminal-summary")
  const terminalGrid = byId("terminal-grid")
  const detailBackdrop = byId("detail-backdrop")
  const detailDrawer = byId("detail-drawer")
  const drawerHeadBadges = byId("drawer-head-badges")
  const drawerTitle = byId("drawer-title")
  const drawerBody = byId("drawer-body")
  const drawerCloseBtn = byId<HTMLButtonElement>("drawer-close-btn")

  const state = readFilterStateFromUrl(window.location.search)
  let lastOverview: TaskOverviewResponse | null = null
  let autoRefreshEnabled = true
  let detailRequestSeq = 0
  let lastTriggerEl: HTMLElement | null = null

  searchInput.value = state.query
  sortSelect.value = state.sort

  const syncViewToggle = (): void => {
    viewTableBtn.setAttribute("aria-pressed", String(state.view === "table"))
    viewBoardBtn.setAttribute("aria-pressed", String(state.view === "board"))
  }

  const closeDrawer = (): void => {
    state.selectedTaskId = ""
    detailDrawer.dataset.open = "false"
    detailDrawer.setAttribute("aria-hidden", "true")
    detailBackdrop.hidden = true
    writeFilterStateToUrl(state)
    renderOverview()
    if (lastTriggerEl && lastTriggerEl.isConnected) lastTriggerEl.focus()
    lastTriggerEl = null
  }

  const openTaskDetail = async (taskId: string, captureTrigger = true): Promise<void> => {
    if (captureTrigger && document.activeElement instanceof HTMLElement && !detailDrawer.contains(document.activeElement)) {
      lastTriggerEl = document.activeElement
    }
    state.selectedTaskId = taskId
    writeFilterStateToUrl(state)
    detailBackdrop.hidden = false
    detailDrawer.dataset.open = "true"
    detailDrawer.setAttribute("aria-hidden", "false")
    drawerHeadBadges.replaceChildren()
    drawerTitle.textContent = "Loading task…"
    drawerBody.replaceChildren(el("p", "lc-small-print", `Fetching ${taskId}…`))
    renderOverview()

    const seq = ++detailRequestSeq
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store" })
      if (seq !== detailRequestSeq) return
      const payload = (await res.json()) as TaskDetailResponse & { error?: string; detail?: string }
      if (!res.ok) {
        drawerTitle.textContent = "Task unavailable"
        drawerBody.replaceChildren(el("p", "lc-small-print", payload.detail || `HTTP ${res.status}`))
        return
      }
      renderTaskDetailDrawer(drawerHeadBadges, drawerTitle, drawerBody, payload.task, (nextId) => {
        void openTaskDetail(nextId, false)
      })
    } catch (err) {
      if (seq !== detailRequestSeq) return
      drawerTitle.textContent = "Failed to load task"
      drawerBody.replaceChildren(el("p", "lc-small-print", err instanceof Error ? err.message : String(err)))
    }
  }

  const renderOverview = (): void => {
    syncViewToggle()
    if (!lastOverview) return

    loadingState.hidden = true
    renderSummaryStrip(summaryEl, lastOverview.counts, state, () => {
      writeFilterStateToUrl(state)
      renderOverview()
    })
    renderFilterChips(filterChipsEl, lastOverview.counts, state, {
      onChange: () => {
        writeFilterStateToUrl(state)
        renderOverview()
      },
      onToggleAuditPlans: () => {
        state.includeAuditPlans = !state.includeAuditPlans
        writeFilterStateToUrl(state)
        void fetchOverview()
      },
      onReset: () => {
        resetFilters(state)
        searchInput.value = ""
        projectSelect.value = ""
        chainSelect.value = ""
        writeFilterStateToUrl(state)
        renderOverview()
      },
    })

    syncSelectOptions(projectSelect, "All projects", lastOverview.projects, state.project)
    syncSelectOptions(chainSelect, "All chains", lastOverview.chains, state.chain)

    const matching = filterAndSortTasks(lastOverview.tasks, state)
    tableCount.textContent = String(matching.length)
    tableScopeNote.textContent =
      lastOverview.counts.auditPlansHidden > 0
        ? `${lastOverview.counts.auditPlansHidden} audit-plans hidden`
        : "Showing all chains"

    if (matching.length === 0) {
      tableView.hidden = true
      boardView.hidden = true
      emptyState.hidden = false
      if (lastOverview.counts.total === 0) {
        emptyTitle.textContent = "No tasks stored yet"
        emptyDetail.textContent =
          lastOverview.counts.auditPlansHidden > 0
            ? `${lastOverview.counts.auditPlansHidden} audit-plans task(s) are hidden by default. Enable "Include audit-plans" to inspect them.`
            : "Create a task with `rattorney task create` to see it here."
        emptyResetBtn.hidden = true
      } else {
        emptyTitle.textContent = "No tasks match these filters"
        emptyDetail.textContent = "Adjust or reset your active filters to see matching tasks."
        emptyResetBtn.hidden = !hasActiveFilters(state)
      }
      return
    }

    emptyState.hidden = true
    if (state.view === "table") {
      boardView.hidden = true
      tableView.hidden = false
      renderTaskTable(tableBody, matching, state.selectedTaskId, (id) => {
        void openTaskDetail(id)
      })
    } else {
      tableView.hidden = true
      boardView.hidden = false
      renderTaskBoard(boardLanes, terminalFold, terminalSummary, terminalGrid, matching, state, (id) => {
        void openTaskDetail(id)
      })
    }
  }

  const fetchOverview = async (): Promise<void> => {
    refreshBtn.disabled = true
    try {
      const qs = state.includeAuditPlans ? "?includeAuditPlans=1" : ""
      const res = await fetch(`/api/tasks${qs}`, { cache: "no-store" })
      const payload = (await res.json()) as TaskOverviewResponse & { detail?: string; recovery?: string }
      if (!res.ok) {
        throw new Error([payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "))
      }
      lastOverview = payload
      errorBox.hidden = true
      const ts = new Date(payload.generatedAt).toLocaleTimeString()
      metaEl.textContent = `${payload.counts.total} tasks · ${payload.counts.ready} ready · Updated ${ts}`
      renderOverview()
      if (state.selectedTaskId && detailDrawer.dataset.open !== "true") {
        void openTaskDetail(state.selectedTaskId, false)
      }
    } catch (err) {
      loadingState.hidden = true
      errorBox.hidden = false
      const message = err instanceof Error ? err.message : String(err)
      errorDetail.textContent = message
      metaEl.textContent = `Refresh failed: ${message}`
    } finally {
      refreshBtn.disabled = false
    }
  }

  const setView = (mode: ViewMode): void => {
    state.view = mode
    writeFilterStateToUrl(state)
    renderOverview()
  }

  viewTableBtn.addEventListener("click", () => setView("table"))
  viewBoardBtn.addEventListener("click", () => setView("board"))
  refreshBtn.addEventListener("click", () => void fetchOverview())
  retryBtn.addEventListener("click", () => void fetchOverview())

  autoRefreshBtn.addEventListener("click", () => {
    autoRefreshEnabled = !autoRefreshEnabled
    autoRefreshBtn.setAttribute("aria-checked", String(autoRefreshEnabled))
  })

  searchInput.addEventListener("input", () => {
    state.query = searchInput.value
    writeFilterStateToUrl(state)
    renderOverview()
  })

  projectSelect.addEventListener("change", () => {
    state.project = projectSelect.value
    writeFilterStateToUrl(state)
    renderOverview()
  })

  chainSelect.addEventListener("change", () => {
    state.chain = chainSelect.value
    writeFilterStateToUrl(state)
    renderOverview()
  })

  sortSelect.addEventListener("change", () => {
    state.sort = sortSelect.value as SortMode
    writeFilterStateToUrl(state)
    renderOverview()
  })

  emptyResetBtn.addEventListener("click", () => {
    resetFilters(state)
    searchInput.value = ""
    projectSelect.value = ""
    chainSelect.value = ""
    writeFilterStateToUrl(state)
    renderOverview()
  })

  drawerCloseBtn.addEventListener("click", closeDrawer)
  detailBackdrop.addEventListener("click", closeDrawer)

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && detailDrawer.dataset.open === "true") {
      event.preventDefault()
      closeDrawer()
      return
    }
    if (isTypingTarget(event.target)) return
    if (event.key === "/") {
      event.preventDefault()
      searchInput.focus()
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
