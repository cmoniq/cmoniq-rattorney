import { DEFAULT_VISIBLE_LIMIT, type FilterState } from "./filters.js"
import { isTypingTarget, workspaceForView, type PageElements } from "./page-elements.js"
import { renderAttentionBanner } from "./render-summary.js"
import type { TaskOverviewResponse, ViewMode } from "./types.js"

/** Update the `Overview` workspace tab badge with active vs folded-stale items needing attention (`SRQ-RAT-212`, `SRQ-RAT-218`). */
export function syncOverviewNavBadge(
  badgeEl: HTMLElement,
  activeAttention: number,
  staleAttention = 0,
): void {
  const active = Math.max(0, activeAttention)
  const stale = Math.max(0, staleAttention)
  if (active > 0) {
    badgeEl.textContent = String(active)
    badgeEl.hidden = false
    badgeEl.dataset.tone = "bad"
    const staleNote =
      stale > 0 ? ` (+ ${stale} stale/not-running request${stale === 1 ? "" : "s"} folded)` : ""
    badgeEl.title = `${active} active item${active === 1 ? "" : "s"} needing attention right now${staleNote}`
    return
  }
  if (stale > 0) {
    badgeEl.textContent = String(stale)
    badgeEl.hidden = false
    badgeEl.dataset.tone = "warn"
    badgeEl.title = `${stale} stale/not-running request${stale === 1 ? "" : "s"} folded in Overview`
    return
  }
  badgeEl.textContent = "0"
  badgeEl.hidden = true
  badgeEl.dataset.tone = "bad"
  badgeEl.title = "Nothing needing attention right now"
}

/** Update the `Live` workspace tab badge to show `needsAttention` when non-zero (`SRQ-RAT-212`). */
export function syncLiveNavBadge(
  badgeEl: HTMLElement,
  counts: { readonly total: number; readonly needsAttention: number },
): void {
  const badgeCount = counts.needsAttention > 0 ? counts.needsAttention : counts.total
  badgeEl.textContent = String(badgeCount)
  badgeEl.hidden = badgeCount === 0
  if (counts.needsAttention > 0) badgeEl.dataset.tone = "bad"
  else delete badgeEl.dataset.tone
  badgeEl.title =
    counts.needsAttention > 0
      ? `${counts.needsAttention} live request${counts.needsAttention === 1 ? "" : "s"} needing attention (${counts.total} total)`
      : `${counts.total} live request${counts.total === 1 ? "" : "s"}`
}

/** Sync the auto-hiding `Tasks` attention banner strictly for off-tab or filtered-out urgent items (`SRQ-RAT-212`). */
export function syncTasksAttentionBanner(
  dom: PageElements,
  overview: TaskOverviewResponse | null,
  state: FilterState,
  liveNeedsAttention: number,
  callbacks: {
    readonly onOpenLiveAttention: () => void
    readonly onFilterChanged: () => void
    readonly onOpenBackend: () => void
  },
): void {
  if (!overview || workspaceForView(state.view) !== "tasks") {
    dom.attentionBanner.hidden = true
    return
  }
  const humanFilteredOut =
    state.excludeHumanHandoff ||
    (state.effectiveStatuses.size > 0 && !state.effectiveStatuses.has("blocked")) ||
    state.handoffTo === "agent"
  renderAttentionBanner(dom.attentionBanner, {
    liveNeedsAttention,
    humanHandoffCount: humanFilteredOut ? (overview.counts.humanHandoff ?? 0) : 0,
    parkedConflicts: overview.backend?.offline?.parkedConflicts ?? 0,
    onOpenLiveAttention: callbacks.onOpenLiveAttention,
    onFilterNeedsHuman: () => {
      state.activeOnly = true
      state.statuses.clear()
      state.effectiveStatuses.clear()
      state.effectiveStatuses.add("blocked")
      state.handoffTo = "human"
      state.excludeHumanHandoff = false
      state.readyOnly = false
      state.visibleLimit = DEFAULT_VISIBLE_LIMIT
      callbacks.onFilterChanged()
    },
    onOpenBackend: callbacks.onOpenBackend,
  })
}

/** Wire global keyboard shortcuts (`Escape` drawer/dialog stack, `/` search focus, `r` manual refresh). */
export function bindGlobalCockpitShortcuts(
  dom: PageElements,
  callbacks: {
    readonly isInfoOpen: () => boolean
    readonly closeInfo: () => void
    readonly isComposerOpen: () => boolean
    readonly closeComposer: () => void
    readonly isQuotapusOpen: () => boolean
    readonly closeQuotapus: () => void
    readonly isDrawerOpen: () => boolean
    readonly closeDrawer: () => void
    readonly onRefresh: () => void
  },
): void {
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (callbacks.isInfoOpen()) {
        event.preventDefault()
        callbacks.closeInfo()
        return
      }
      if (callbacks.isComposerOpen()) {
        event.preventDefault()
        callbacks.closeComposer()
        return
      }
      if (callbacks.isQuotapusOpen()) {
        event.preventDefault()
        callbacks.closeQuotapus()
        return
      }
      if (callbacks.isDrawerOpen()) {
        event.preventDefault()
        callbacks.closeDrawer()
        return
      }
    }
    if (isTypingTarget(event.target)) return
    if (event.key === "/") {
      event.preventDefault()
      dom.searchInput.focus()
    } else if (event.key === "r" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      callbacks.onRefresh()
    }
  })
}

/** Hide every workspace content container before activating the selected view. */
export function hideAllWorkspaceViews(dom: PageElements): void {
  dom.emptyState.hidden = true
  dom.overviewView.hidden = true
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

/** Wire top workspace tab buttons, sub-view toggles, and filter toolbar action buttons. */
export function bindCockpitToolbarControls(
  dom: PageElements,
  callbacks: {
    readonly onSelectWorkspace: (workspace: string) => void
    readonly onSelectView: (mode: ViewMode) => void
    readonly onRefreshAll: () => void
    readonly onRetry: () => void
    readonly onToggleAutoRefresh: () => void
    readonly onToggleFilters: () => void
    readonly onClearFilters: () => void
    readonly onIncludeClosed: () => void
  },
): void {
  for (const btn of dom.workspaceButtons) {
    btn.addEventListener("click", () => {
      const workspace = btn.dataset.workspace
      if (workspace) callbacks.onSelectWorkspace(workspace)
    })
  }
  for (const btn of dom.subnavButtons) {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.subview as ViewMode | undefined
      if (mode) callbacks.onSelectView(mode)
    })
  }
  dom.refreshBtn.addEventListener("click", callbacks.onRefreshAll)
  dom.retryBtn.addEventListener("click", callbacks.onRetry)
  dom.autoRefreshBtn.addEventListener("click", callbacks.onToggleAutoRefresh)
  dom.filtersToggleBtn.addEventListener("click", callbacks.onToggleFilters)
  dom.clearFiltersBtn.addEventListener("click", callbacks.onClearFilters)
  dom.emptyResetBtn.addEventListener("click", callbacks.onClearFilters)
  dom.emptyShowAllBtn.addEventListener("click", callbacks.onIncludeClosed)
}

/** Return the view mode representing a workspace switch while preserving last Tasks/Delivery sub-views. */
export function resolveWorkspaceTargetView(
  workspace: string,
  lastTasksSubView: "tickets" | "board" | "table",
  lastDeliverySubView: "chains" | "planned" | "closed" | "changes",
): ViewMode | undefined {
  if (workspace === "overview") return "overview"
  if (workspace === "requests") return "requests"
  if (workspace === "tasks") return lastTasksSubView
  if (workspace === "delivery") return lastDeliverySubView
  if (workspace === "incidents") return "incidents"
  if (workspace === "memories") return "memories"
  return undefined
}
