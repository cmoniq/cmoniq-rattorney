import { createAnalyticsController } from "./analytics-controller.js"
import { createCockpitActions } from "./cockpit-actions.js"
import {
  bindCockpitToolbarControls, bindGlobalCockpitShortcuts, hideAllWorkspaceViews,
  resolveWorkspaceTargetView, syncLiveNavBadge, syncOverviewNavBadge, syncTasksAttentionBanner,
} from "./cockpit-chrome.js"
import { mountDefaultCockpitSwitcher } from "./cockpit-switcher.js"
import { createDetailDrawerController } from "./drawer-controller.js"
import { applyEmbedPaneMode, loadIncidentIntoDrawer, syncOpenFullLink } from "./embed-and-deep-link.js"
import { DEFAULT_VISIBLE_LIMIT, readFilterStateFromUrl, resetFilters, writeFilterStateToUrl } from "./filters.js"
import { createTaskLaunchController } from "./ide-launch.js"
import { initInfoDialog } from "./info-dialog.js"
import { findLiveSessionForClaim } from "./live-task-relation.js"
import {
  bindFilterInputListeners, bindPageElements, syncControlInputs,
  syncHostOptions, syncSelectOptions, workspaceForView,
} from "./page-elements.js"
import { createBackendStatusController } from "./render-backend.js"
import { mountLaunchComposer } from "./render-launch-composer.js"
import { computeOverviewAttentionCounts, renderOverviewView } from "./render-overview.js"
import { createQuotapusSliderController } from "./render-quotapus-drawer.js"
import { renderIncidentDrawer } from "./render-record-drawer.js"
import { renderFilterGroups, renderSummaryStrip } from "./render-summary.js"
import { renderTaskWorkspaceView } from "./render-workspace-view.js"
import { createLiveRequestsController } from "./requests-controller.js"
import { startTheme } from "./theme.js"
import type { TaskOverviewResponse, ViewMode, WorkspaceId } from "./types.js"
import { createWorkersPoller } from "./workers-controller.js"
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
  let lastLiveCounts = { total: 0, needsAttention: 0, staleNeedsAttention: 0 }
  let lastActiveIncidents = 0, lastDegradedWorkers = 0

  let lastTasksSubView: "tickets" | "board" | "table" =
    state.view === "board" || state.view === "table" ? state.view : "tickets"
  let lastDeliverySubView: "chains" | "planned" | "closed" | "changes" =
    state.view === "planned" || state.view === "closed" || state.view === "changes" ? state.view : "chains"

  const launcher = createTaskLaunchController(dom.toastEl)
  const drawer = createDetailDrawerController(dom, state, () => { writeFilterStateToUrl(state); renderOverview() }, launcher, {
    onOpenSession: (sid, cockpits) => actions.openSession(sid, cockpits),
    onViewInLive: (sid) => actions.openLiveSession(sid),
    onResumeSession: (sid, ide) => actions.resumeSession(sid, ide),
    getLiveSession: (sid) => findLiveSessionForClaim(liveRequests.getData()?.sessions, sid),
    onTaskMutated: (_detail, message) => { launcher.showToast(message, "good"); void fetchOverview(true) },
    getKnownHosts: () => (lastOverview?.hosts ?? []).map((host) => host.name),
    onToast: (message, tone) => launcher.showToast(message, tone),
  })
  const backendStatus = createBackendStatusController(dom, (id) => void drawer.open(id), {
    onInspectConflict: (conflict) => actions.openConflictInDrawer(conflict),
    onConflictResolved: (_backend, message) => { launcher.showToast(message, "good"); void fetchOverview(true) },
    onToast: (message, tone) => launcher.showToast(message, tone),
  })
  const quotapusSlider = createQuotapusSliderController(dom, launcher, () => { if (state.view === "overview") renderOverview() })
  const cockpitSwitcher = mountDefaultCockpitSwitcher()
  const infoDialog = initInfoDialog()

  const updateMetaBar = (): void => {
    if (!lastOverview) return
    const ts = new Date(lastOverview.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    dom.metaEl.textContent = `${autoRefreshEnabled ? "Live" : "Paused"} · ${ts}`
  }

  const updateOverviewBadge = (): void => {
    const attn = computeOverviewAttentionCounts({
      overview: lastOverview, liveNeedsAttention: lastLiveCounts.needsAttention,
      liveStaleNeedsAttention: lastLiveCounts.staleNeedsAttention, activeIncidents: lastActiveIncidents, degradedWorkers: lastDegradedWorkers,
    })
    syncOverviewNavBadge(dom.overviewNavCount, attn.active, attn.stale)
  }

  const updateAttentionBanner = (): void => {
    const activeLive = Math.max(0, lastLiveCounts.needsAttention - lastLiveCounts.staleNeedsAttention)
    syncTasksAttentionBanner(dom, lastOverview, state, activeLive, {
      onOpenLiveAttention: () => { liveRequests.setSelectedSession(""); liveRequests.setFilterMode("attention"); setView("requests") },
      onFilterChanged: () => { writeFilterStateToUrl(state); renderOverview() },
      onOpenBackend: () => backendStatus.setOpen(true),
    })
  }

  const liveRequests = createLiveRequestsController(dom, {
    onSelectRequest: (req, cockpits) => actions.openLiveRequestInDrawer(req, cockpits),
    onLoadSession: (sid, cockpits, hid) => actions.openSession(sid, cockpits, hid),
    onFocusSession: (sid, ide) => actions.focusSession(sid, ide),
    onResumeSession: (sid, ide) => actions.resumeSession(sid, ide),
    onSelectTask: (id) => void drawer.open(id),
    onCountsChange: (counts) => {
      lastLiveCounts = {
        total: counts.total,
        needsAttention: counts.needsAttention,
        staleNeedsAttention: counts.staleNeedsAttention ?? 0,
      }
      syncLiveNavBadge(dom.liveNavCount, counts)
      updateOverviewBadge()
      updateAttentionBanner()
      updateMetaBar()
      if (state.view === "overview") renderOverview()
      drawer.rerender()
    },
  })

  const workRecords = createWorkRecordsController(dom, {
    onSelectTask: (id) => void drawer.open(id),
    onSelectIncident: (inc, cockpits) => {
      state.selectedIncidentId = inc.id
      drawer.openCustom((badges, titleEl, bodyEl) => {
        renderIncidentDrawer(badges, titleEl, bodyEl, inc, cockpits, (taskId) => void drawer.open(taskId, false))
      }, { preserve: "incident" })
    },
    onSelectMemory: (mem, allMemories) => actions.openMemoryInDrawer(mem, allMemories),
    onStateChange: () => { writeFilterStateToUrl(state); syncControlInputs(dom, state) },
    onIncidentCounts: (counts) => {
      lastActiveIncidents = counts.active
      dom.incidentsNavCount.textContent = String(counts.active)
      dom.incidentsNavCount.hidden = counts.active === 0
      dom.incidentsNavCount.dataset.tone = counts.highOrCriticalActive > 0 ? "bad" : "warn"
      updateOverviewBadge()
      if (state.view === "overview") renderOverview()
    },
  })

  const setView = (mode: ViewMode): void => {
    state.view = mode
    if (mode === "tickets" || mode === "board" || mode === "table") lastTasksSubView = mode
    if (mode === "chains" || mode === "planned" || mode === "closed" || mode === "changes") lastDeliverySubView = mode
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    writeFilterStateToUrl(state)
    renderOverview()
    if (mode === "changes") void analytics.fetch(state, lastOverview?.cockpits ?? {})
  }

  const openTasksPreset = (preset: "all" | "human" | "open" | "waiting" | "backlog"): void => {
    resetFilters(state)
    if (preset === "human") { state.effectiveStatuses.add("blocked"); state.handoffTo = "human" }
    else if (preset === "open") state.effectiveStatuses.add("open")
    else if (preset === "waiting") state.effectiveStatuses.add("waiting")
    else if (preset === "backlog") state.effectiveStatuses.add("backlog")
    setView(lastTasksSubView)
  }

  const actions = createCockpitActions({
    state, drawer, launcher, liveRequests, backendStatus,
    openQuotapus: () => quotapusSlider.open(), openTasksPreset, setView, refreshTasks: (force) => fetchOverview(force),
  })

  launcher.setOnTasksMutated(() => void fetchOverview(true))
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

  const setWorkspace = (workspace: WorkspaceId): void => {
    const target = resolveWorkspaceTargetView(workspace, lastTasksSubView, lastDeliverySubView)
    if (target) setView(target)
  }

  const clearAllFilters = (): void => {
    const auditChanged = state.includeAuditPlans
    resetFilters(state)
    state.includeAuditPlans = false
    state.closedStatusFilter = ""
    writeFilterStateToUrl(state)
    if (auditChanged) void fetchOverview()
    else {
      renderOverview()
      if (state.view === "changes") void analytics.fetch(state, lastOverview?.cockpits ?? {}, true)
    }
  }

  const renderOverview = (): void => {
    syncControlInputs(dom, state)

    if (state.view === "requests") {
      dom.loadingState.hidden = true
      hideAllWorkspaceViews(dom)
      dom.requestsView.hidden = false
      liveRequests.render(state, lastOverview?.cockpits ?? {}, lastOverview?.tasks ?? [], lastOverview?.launcher?.dispatcher, workersPoller.getWorkers())
      return
    }

    if (state.view === "overview") {
      if (!lastOverview && !liveRequests.getData()) return
      dom.loadingState.hidden = true
      hideAllWorkspaceViews(dom)
      dom.overviewView.hidden = false
      const cockpits = lastOverview?.cockpits ?? {}
      renderOverviewView(dom.overviewView, {
        overview: lastOverview, live: liveRequests.getData(), incidents: workRecords.getIncidents(),
        quotapus: quotapusSlider.getSummary(), workers: workersPoller.getWorkers(),
      }, actions.buildOverviewCallbacks(cockpits))
      return
    }

    if (!lastOverview) return

    dom.loadingState.hidden = true
    const isTasksWorkspace = workspaceForView(state.view) === "tasks"
    if (isTasksWorkspace) {
      updateAttentionBanner()
      renderSummaryStrip(dom.summaryEl, lastOverview.counts, state, {
        onChange: () => { writeFilterStateToUrl(state); renderOverview() },
        onSwitchView: (mode) => setView(mode),
      })
    } else {
      dom.attentionBanner.hidden = true
      dom.summaryEl.hidden = true
    }
    renderFilterGroups(dom.filterGroupsEl, lastOverview.tasks, lastOverview.counts, state, {
      onChange: () => { writeFilterStateToUrl(state); renderOverview() },
      onSwitchView: (mode) => setView(mode),
      onToggleAuditPlans: () => {
        state.includeAuditPlans = !state.includeAuditPlans
        state.visibleLimit = DEFAULT_VISIBLE_LIMIT
        writeFilterStateToUrl(state)
        void fetchOverview()
      },
      ...(lastOverview.localHost ? { localHost: lastOverview.localHost } : {}),
    })

    syncSelectOptions(dom.projectSelect, "All projects", lastOverview.projects, state.project)
    syncSelectOptions(dom.chainSelect, "All chains", lastOverview.chains, state.chain)
    syncSelectOptions(dom.tagSelect, "All tags", lastOverview.tags, state.tag)
    syncSelectOptions(dom.modelSelect, "All models", lastOverview.models, state.model)
    syncHostOptions(dom.hostSelect, lastOverview.hosts ?? [], lastOverview.localHost, state.host)

    hideAllWorkspaceViews(dom)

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
      onChange: () => { writeFilterStateToUrl(state); renderOverview() },
      onRerender: () => renderOverview(),
      onSetView: (mode) => setView(mode),
      executionContext: { ...(lastOverview.localHost ? { localHost: lastOverview.localHost } : {}), workers: workersPoller.getWorkers(), liveSessions: liveRequests.getData()?.sessions ?? [], onOpenSession: (sid) => actions.openLiveSession(sid) },
    })
  }

  const workersPoller = createWorkersPoller(() => {
    lastDegradedWorkers = workersPoller.getWorkers().filter((w) => w.stale || w.state === "degraded").length; updateOverviewBadge()
    if (state.view === "overview" || state.view === "requests") renderOverview()
  })
  const fetchWorkers = (forceRefresh = false): Promise<void> => workersPoller.refresh(forceRefresh)

  let overviewSeq = 0
  const fetchOverview = async (forceRefresh = false): Promise<void> => {
    const seq = ++overviewSeq
    dom.refreshBtn.disabled = true
    if (forceRefresh || !lastOverview) {
      dom.errorBox.hidden = true
      if (state.view !== "requests" && (state.view !== "overview" || !liveRequests.getData())) {
        hideAllWorkspaceViews(dom)
        dom.loadingState.hidden = false
      }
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
      launcher.setLocalHost(payload.localHost)
      launcher.setKnownHosts((payload.hosts ?? []).map((host) => host.name))
      launcher.setLauncher(payload.launcher)
      launcher.syncTaskCatalog(payload.tasks)
      backendStatus.update(payload.backend)
      dom.errorBox.hidden = true
      updateMetaBar()
      updateOverviewBadge()
      renderOverview()
      if (state.view === "changes") void analytics.fetch(state, payload.cockpits ?? {}, true)
      if (state.view === "incidents" || state.view === "memories") {
        workRecords.refreshActive(state, payload.cockpits ?? {}, forceRefresh)
      }
      if (!bootDeepLinkOpened && !drawer.isOpen()) {
        bootDeepLinkOpened = true
        if (state.selectedTaskId) void drawer.open(state.selectedTaskId, false)
        else if (state.selectedIncidentId) void loadIncidentIntoDrawer(drawer, state.selectedIncidentId, payload.cockpits ?? {}, (id) => void drawer.open(id, false))
        else if (state.selectedSessionId) actions.openSession(state.selectedSessionId, payload.cockpits ?? {})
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

  bindCockpitToolbarControls(dom, {
    onSelectWorkspace: (workspace) => setWorkspace(workspace as WorkspaceId),
    onSelectView: setView,
    onRefreshAll: () => {
      void fetchOverview(true)
      void fetchWorkers(true)
      void liveRequests.refresh(true)
      void workRecords.preloadIncidents(true)
      void quotapusSlider.refresh(true)
      void cockpitSwitcher.refresh(true)
    },
    onRetry: () => void fetchOverview(true),
    onToggleAutoRefresh: () => {
      autoRefreshEnabled = !autoRefreshEnabled
      dom.autoRefreshBtn.setAttribute("aria-checked", String(autoRefreshEnabled))
      liveRequests.setLiveEnabled(autoRefreshEnabled)
      updateMetaBar()
    },
    onToggleFilters: () => { state.filtersExpanded = !state.filtersExpanded; syncControlInputs(dom, state) },
    onClearFilters: clearAllFilters,
    onIncludeClosed: () => { state.activeOnly = false; writeFilterStateToUrl(state); renderOverview() },
  })

  bindFilterInputListeners(dom, state, (reloadAnalytics = false) => {
    state.visibleLimit = DEFAULT_VISIBLE_LIMIT
    writeFilterStateToUrl(state)
    renderOverview()
    if (reloadAnalytics && state.view === "changes") void analytics.fetch(state, lastOverview?.cockpits ?? {}, true)
  })

  bindGlobalCockpitShortcuts(dom, {
    isInfoOpen: () => infoDialog.isOpen(),
    closeInfo: () => infoDialog.close(),
    isComposerOpen: () => launcher.getState().composerOpen,
    closeComposer: () => launcher.closeComposer(),
    isQuotapusOpen: () => quotapusSlider.isOpen(),
    closeQuotapus: () => quotapusSlider.close(),
    isDrawerOpen: () => drawer.isOpen(),
    closeDrawer: () => drawer.close(),
    onRefresh: () => { void fetchOverview(true); void fetchWorkers(true); void liveRequests.refresh(true); void workRecords.preloadIncidents(true) },
  })

  if (workspaceForView(state.view) === "requests") renderOverview()
  void fetchOverview()
  void fetchWorkers()
  void workRecords.preloadIncidents(false)
  window.setInterval(() => {
    if (autoRefreshEnabled && !document.hidden) { void fetchOverview(); void fetchWorkers(); void quotapusSlider.refresh(false) }
  }, AUTO_REFRESH_MS)
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true })
else boot()
