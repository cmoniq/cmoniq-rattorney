import { filterAndSortTasks, matchesSharedScopeFilters, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderEmptyOverviewState, type PageElements } from "./page-elements.js"
import { renderTaskBoard } from "./render-board.js"
import { renderChainsView } from "./render-chains.js"
import { renderClosedView } from "./render-closed.js"
import { renderPlannedView } from "./render-planned.js"
import { renderTaskTable } from "./render-table.js"
import { renderPaginationBar, renderTicketsGrid } from "./render-tickets-view.js"
import type { TaskOverviewResponse, ViewMode } from "./types.js"

/** Render the active task-backed view (Chains, Planned, Closed, Tickets, Board, or Table). */
export function renderTaskWorkspaceView(
  dom: PageElements,
  overview: TaskOverviewResponse,
  state: FilterState,
  launcher: TaskLaunchController,
  callbacks: {
    readonly onSelectTask: (id: string) => void
    readonly onChange: () => void
    readonly onRerender: () => void
    readonly onSetView: (mode: ViewMode) => void
  },
): void {
  if (state.view === "chains") {
    dom.chainsView.hidden = false
    const scoped = overview.tasks.filter((item) => matchesSharedScopeFilters(item, state))
    renderChainsView(dom.chainsView, scoped, overview.tasks, state, {
      onSelectTask: callbacks.onSelectTask,
      onChange: callbacks.onChange,
      onFilterChainInTickets: (chainName) => {
        state.chain = chainName
        state.activeOnly = false
        callbacks.onSetView("tickets")
      },
      launcher,
    })
    return
  }

  if (state.view === "planned") {
    dom.plannedView.hidden = false
    const scoped = overview.tasks.filter((item) => matchesSharedScopeFilters(item, state))
    renderPlannedView(dom.plannedView, scoped, state.selectedTaskId, callbacks.onSelectTask, launcher)
    return
  }

  if (state.view === "closed") {
    dom.closedView.hidden = false
    const scoped = overview.tasks.filter((item) => matchesSharedScopeFilters(item, state))
    renderClosedView(dom.closedView, scoped, state, {
      onSelectTask: callbacks.onSelectTask,
      onChange: callbacks.onRerender,
    })
    return
  }

  const matching = filterAndSortTasks(overview.tasks, state)
  const scopeText = [
    state.activeOnly ? "Active only" : "All statuses",
    overview.counts.auditPlansHidden > 0 ? `${overview.counts.auditPlansHidden} audit-plans hidden` : "All chains",
  ].join(" · ")
  dom.ticketsCount.textContent = String(matching.length)
  dom.ticketsScopeNote.textContent = scopeText
  dom.tableCount.textContent = String(matching.length)
  dom.tableScopeNote.textContent = scopeText

  if (matching.length === 0) {
    renderEmptyOverviewState(dom, state, overview.counts)
    return
  }

  if (state.view === "table") {
    dom.tableView.hidden = false
    const visible = matching.slice(0, state.visibleLimit)
    renderTaskTable(dom.tableBody, visible, state.selectedTaskId, callbacks.onSelectTask, launcher)
    renderPaginationBar(dom.tablePager, visible.length, matching.length, "tasks", state, callbacks.onRerender)
  } else if (state.view === "board") {
    dom.boardView.hidden = false
    renderTaskBoard(
      dom.boardLanes,
      dom.terminalFold,
      dom.terminalSummary,
      dom.terminalGrid,
      matching,
      state,
      callbacks.onSelectTask,
      launcher,
    )
  } else {
    dom.ticketsView.hidden = false
    renderTicketsGrid(dom.ticketsGrid, dom.ticketsPager, matching, state, {
      onSelectTask: callbacks.onSelectTask,
      onChange: callbacks.onRerender,
      launcher,
    })
  }
}
