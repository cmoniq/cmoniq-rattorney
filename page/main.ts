import { createAnalyticsController } from "./analytics-controller.js"
import { mountDefaultCockpitSwitcher } from "./cockpit-switcher.js"
import { createDetailDrawerController } from "./drawer-controller.js"
import { applyEmbedPaneMode, loadIncidentIntoDrawer, syncOpenFullLink } from "./embed-and-deep-link.js"
import { DEFAULT_VISIBLE_LIMIT, readFilterStateFromUrl, resetFilters, writeFilterStateToUrl } from "./filters.js"
import { createTaskLaunchController } from "./ide-launch.js"
import { initInfoDialog } from "./info-dialog.js"
import {
  bindFilterInputListeners,
  bindPageElements,
  isTypingTarget,
  syncControlInputs,
  syncSelectOptions,
  workspaceForView,
} from "./page-elements.js"
import { createBackendStatusController } from "./render-backend.js"
import { mountLaunchComposer } from "./render-launch-composer.js"
import { createQuotapusSliderController } from "./render-quotapus-drawer.js"
import { renderIncidentDrawer, renderLiveRequestDrawer, renderMemoryDrawer } from "./render-record-drawer.js"
import { loadSessionIntoDrawer, resumeSessionInIdeClient } from "./render-session-drawer.js"
import { renderFilterGroups, renderSummaryStrip } from "./render-summary.js"
import { renderTaskWorkspaceView } from "./render-workspace-view.js"
import { createLiveRequestsController } from "./requests-controller.js"
import { startTheme } from "./theme.js"
import type { TaskOverviewResponse, ViewMode, WorkspaceId } from "./types.js"
import { createWorkRecordsController } from "./work-records-controller.js"

const AUTO_REFRESH_MS = 15_000

function boot(): void {
  startTheme()
  applyEmbedPaneMode()
  syncOpenFullLink()
  const dom = bindPageElements()
  const state = readFilterStateFromUrl(window.location.search)
  let bootDeepLinkOpened = false

  let lastOverview: TaskOverviewResponse | null = null
  let autoRefreshEnabled = true

  let lastTasksSubView: "tickets" | "board" | "table" =
    state.view === "board" || state.view === "table" ? state.view : "tickets"
  let lastDeliverySubView: "chains" | "planned" | "closed" | "changes" =
    state.view === "planned" || state.view === "closed" || state.view === "changes" ? state.view : "chains"

  const launcher = createTaskLaunchController(dom.toastEl)
  const drawer = createDetailDrawerController(dom, state, () => { writeFilterStateToUrl(state); renderOverview() }, launcher)
  const backendStatus = createBackendStatusController(dom, (id) => void drawer.open(id))
  const quotapusSlider = createQuotapusSliderController(dom, launcher)
  const cockpitSwitcher = mountDefaultCockpitSwitcher()
  const infoDialog = initInfoDialog()

  const updateMetaBar = (): void => {
    if (!lastOverview) return
    const ts = new Date(lastOverview.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    dom.metaEl.textContent = `${autoRefreshEnabled ? "Live" : "Paused"} · ${ts}`
  }

  const resumeSession = (sessionId: string, ide?: string): void => {
    void resumeSessionInIdeClient(sessionId, ide, (msg, tone) => launcher.showToast(msg, tone))
  }
  const openSession = (sessionId: string, cockpits: NonNullable<TaskOverviewResponse["cockpits"]>, highlightId?: string): void => {
    state.selectedSessionId = sessionId
    void loadSessionIntoDrawer(drawer, sessionId, cockpits, (id) => void drawer.open(id, false), highlightId, resumeSession)
  }

  const liveRequests = createLiveRequestsController(dom, {
    onSelectRequest: (req, cockpits) => {
      drawer.openCustom((badges, titleEl, bodyEl) => {
        renderLiveRequestDrawer(badges, titleEl, bodyEl, req, cockpits, (taskId) => void drawer.open(taskId, false), (sid, hid) => openSession(sid, cockpits, hid), resumeSession)
      })
    },
    onLoadSession: (sessionId, cockpits, highlightRequestId) => openSession(sessionId, cockpits, highlightRequestId),
    onResumeSession: resumeSession,
    onSelectTask: (id) => void drawer.open(id),
    onCountsChange: (counts) => {
      dom.liveNavCount.textContent = String(counts.total)
      dom.liveNavCount.hidden = counts.total === 0
      dom.liveNavCount.dataset.tone = counts.needsAttention > 0 ? "bad" : "accent"
      updateMetaBar()
    },
  })
  const openMemoryInDrawer = (
    mem: Parameters<typeof renderMemoryDrawer>[3],
    allMemories: Parameters<typeof renderMemoryDrawer>[4],
  ): void => {
    drawer.openCustom((badges, titleEl, bodyEl) => {
      renderMemoryDrawer(badges, titleEl, bodyEl, mem, allMemories, (nextMem) => openMemoryInDrawer(nextMem, allMemories))
    })
  }
  const workRecords = createWorkRecordsController(dom, {
    onSelectTask: (id) => void drawer.open(id),
    onSelectIncident: (inc, cockpits) => {
      state.selectedIncidentId = inc.id
      drawer.openCustom((badges, titleEl, bodyEl) => {
        renderIncidentDrawer(badges, titleEl, bodyEl, inc, cockpits, (taskId) => void drawer.open(taskId, false))
      }, { preserve: "incident" })
    },
    onSelectMemory: (mem, allMemories) => openMemoryInDrawer(mem, allMemories),
    onStateChange: () => {
      writeFilterStateToUrl(state)
      syncControlInputs(dom, state)
    },
    onIncidentCounts: (counts) => {
      dom.incidentsNavCount.textContent = String(counts.active)
      dom.incidentsNavCount.hidden = counts.active === 0
      dom.incidentsNavCount.dataset.tone = counts.highOrCriticalActive > 0 ? "bad" : "warn"
    },
  })

  mountLaunchComposer(
    { topbarBtn: dom.launchDockBtn, topbarCount: dom.launchDockCount, dockBar: dom.launchDockBar, backdrop: dom.launchBackdrop, sheet: dom.launchSheet },
    launcher,
    () => { launcher.closeComposer(); quotapusSlider.open() },
  )
  let lastLaunchQueueKey = ""
  launcher.subscribe(() => {
    const key = launcher.getState().selectedTasks.map((t) => t.id).join(",")
    if (key === lastLaunchQueueKey) return
    lastLaunchQueueKey = key
    renderOverview()
    drawer.rerender()
  })

  const analytics = createAnalyticsController(dom, {
    onChangeWindow: (win) => {
      state.analyticsDays = win
      writeFilterStateToUrl(state)
      void analytics.fetch(state, lastOverview?.cockpits ?? {}, true)
    },
    onSelectTask: (id) => void drawer.open(id),
  })

  const hideAllViews = (): void => {
    dom.emptyState.hidden = true
    dom.requestsView.hidden = true
    dom.ticketsView.hidden = true
    dom.chainsView.hidden = true
    dom.boardView.hidden = true
    dom.plannedView.hidden = true
    dom.closedView.hidden = true
    dom.changesView.hidden = true
    dom.incidentsView.hidden = true
    dom.memoriesView.hidden = true
    dom.tableView.hidden = true
  }

  const setView = (mode: ViewMode): void => {
    state.view = mode
    if (mode === "tickets" || mode === "board" || mode === "table") lastTasksSubView = mode
    if (mode === "chains" || mode === "planned" || mode === "closed" || mode === "changes") lastDeliverySubView = mode
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    writeFilterStateToUrl(state)
    renderOverview()
    if (mode === "changes") void analytics.fetch(state, lastOverview?.cockpits ?? {})
  }

  const setWorkspace = (workspace: WorkspaceId): void => {
    if (workspace === "requests") setView("requests")
    else if (workspace === "tasks") setView(lastTasksSubView)
    else if (workspace === "delivery") setView(lastDeliverySubView)
    else if (workspace === "incidents") setView("incidents")
    else if (workspace === "memories") setView("memories")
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
      if (state.view === "changes") void analytics.fetch(state, lastOverview?.cockpits ?? {}, true)
    }
  }

  const renderOverview = (): void => {
    syncControlInputs(dom, state)

    if (state.view === "requests") {
      dom.loadingState.hidden = true
      hideAllViews()
      dom.requestsView.hidden = false
      liveRequests.render(state, lastOverview?.cockpits ?? {})
      return
    }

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
    syncSelectOptions(dom.tagSelect, "All tags", lastOverview.tags, state.tag)
    syncSelectOptions(dom.modelSelect, "All models", lastOverview.models, state.model)

    hideAllViews()

    if (state.view === "changes") {
      dom.changesView.hidden = false
      analytics.render(state, lastOverview.cockpits ?? {})
      void analytics.fetch(state, lastOverview.cockpits ?? {})
      return
    }
    if (state.view === "incidents") {
      dom.incidentsView.hidden = false
      workRecords.renderIncidents(state, lastOverview.cockpits ?? {})
      return
    }
    if (state.view === "memories") {
      dom.memoriesView.hidden = false
      workRecords.renderMemories(state)
      return
    }

    renderTaskWorkspaceView(dom, lastOverview, state, launcher, {
      onSelectTask: (id) => void drawer.open(id),
      onChange: () => {
        writeFilterStateToUrl(state)
        renderOverview()
      },
      onRerender: () => renderOverview(),
      onSetView: (mode) => setView(mode),
    })
  }

  let overviewSeq = 0
  const fetchOverview = async (forceRefresh = false): Promise<void> => {
    const seq = ++overviewSeq
    dom.refreshBtn.disabled = true
    if (forceRefresh || !lastOverview) {
      dom.errorBox.hidden = true
      if (state.view !== "requests") { hideAllViews(); dom.loadingState.hidden = false }
    }
    try {
      const params = new URLSearchParams()
      if (state.includeAuditPlans) params.set("includeAuditPlans", "1")
      if (forceRefresh) params.set("refresh", "1")
      const qs = params.toString()
      const res = await fetch(qs ? `/api/tasks?${qs}` : "/api/tasks", { cache: "no-store" })
      if (seq !== overviewSeq) return
      const payload = (await res.json()) as TaskOverviewResponse & { detail?: string; recovery?: string }
      if (seq !== overviewSeq) return
      if (!res.ok) {
        throw new Error([payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "))
      }
      lastOverview = payload
      launcher.setLauncher(payload.launcher)
      launcher.syncTaskCatalog(payload.tasks)
      backendStatus.update(payload.backend)
      dom.errorBox.hidden = true
      updateMetaBar()
      renderOverview()
      if (state.view === "changes") void analytics.fetch(state, payload.cockpits ?? {}, true)
      if (state.view === "incidents" || state.view === "memories") {
        workRecords.refreshActive(state, payload.cockpits ?? {}, forceRefresh)
      }
      if (!bootDeepLinkOpened && !drawer.isOpen()) {
        bootDeepLinkOpened = true
        if (state.selectedTaskId) void drawer.open(state.selectedTaskId, false)
        else if (state.selectedIncidentId) void loadIncidentIntoDrawer(drawer, state.selectedIncidentId, payload.cockpits ?? {}, (id) => void drawer.open(id, false))
        else if (state.selectedSessionId) openSession(state.selectedSessionId, payload.cockpits ?? {})
      }
    } catch (err) {
      if (seq !== overviewSeq) return
      dom.loadingState.hidden = true
      dom.errorBox.hidden = false
      const message = err instanceof Error ? err.message : String(err)
      dom.errorDetail.textContent = message
      dom.metaEl.textContent = `Refresh failed: ${message}`
      void backendStatus.refresh()
    } finally {
      if (seq === overviewSeq) dom.refreshBtn.disabled = false
    }
  }

  for (const btn of dom.workspaceButtons) {
    btn.addEventListener("click", () => {
      const workspace = btn.dataset.workspace as WorkspaceId | undefined
      if (workspace) setWorkspace(workspace)
    })
  }

  for (const btn of dom.subnavButtons) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.subview as ViewMode | undefined
      if (mode) setView(mode)
    })
  }

  dom.refreshBtn.addEventListener("click", () => {
    void fetchOverview(true)
    void liveRequests.refresh(true)
    void quotapusSlider.refresh(true)
    void cockpitSwitcher.refresh(true)
  })
  dom.retryBtn.addEventListener("click", () => void fetchOverview(true))
  dom.autoRefreshBtn.addEventListener("click", () => {
    autoRefreshEnabled = !autoRefreshEnabled
    dom.autoRefreshBtn.setAttribute("aria-checked", String(autoRefreshEnabled))
    liveRequests.setLiveEnabled(autoRefreshEnabled)
    updateMetaBar()
  })
  dom.filtersToggleBtn.addEventListener("click", () => {
    state.filtersExpanded = !state.filtersExpanded
    syncControlInputs(dom, state)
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
    if (reloadAnalytics && state.view === "changes") void analytics.fetch(state, lastOverview?.cockpits ?? {}, true)
  }

  bindFilterInputListeners(dom, state, onFilterInputChange)

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (infoDialog.isOpen()) {
        event.preventDefault()
        infoDialog.close()
        return
      }
      if (launcher.getState().composerOpen) {
        event.preventDefault()
        launcher.closeComposer()
        return
      }
      if (quotapusSlider.isOpen()) {
        event.preventDefault()
        quotapusSlider.close()
        return
      }
      if (drawer.isOpen()) {
        event.preventDefault()
        drawer.close()
        return
      }
    }
    if (isTypingTarget(event.target)) return
    if (event.key === "/") {
      event.preventDefault()
      dom.searchInput.focus()
    } else if (event.key === "r" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      void fetchOverview(true)
      void liveRequests.refresh(true)
    }
  })

  // Render immediately if landing on Live Requests so SSE data appears without waiting for /api/tasks.
  if (workspaceForView(state.view) === "requests") {
    renderOverview()
  }
  void fetchOverview()
  window.setInterval(() => {
    if (autoRefreshEnabled && !document.hidden) {
      void fetchOverview()
      void quotapusSlider.refresh(false)
    }
  }, AUTO_REFRESH_MS)
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true })
} else {
  boot()
}
