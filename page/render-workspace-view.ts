import { filterAndSortTasks, matchesSharedScopeFilters, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderEmptyOverviewState, type PageElements } from "./page-elements.js"
import { renderTaskBoard } from "./render-board.js"
import { renderChainsView } from "./render-chains.js"
import { renderClosedView } from "./render-closed.js"
import { renderPlannedView } from "./render-planned.js"
import { renderGroupedTaskTable, renderTaskTable } from "./render-table.js"
import { renderPaginationBar, renderTicketsGrid } from "./render-tickets-view.js"
import type { OngoingExecutionLookup } from "./task-state-presentation.js"
import type { TaskOverviewResponse, ViewMode } from "./types.js"

function formatTaskScopeNote(
  state: FilterState,
  auditPlansHidden: number,
  groupCount?: number,
): string {
  const parts: string[] = [state.activeOnly ? "Active only" : "All statuses"]
  if (groupCount !== undefined && (state.groupBy === "project" || state.groupBy === "tag")) {
    const noun = state.groupBy === "tag" ? "tag" : "project"
    parts.push(`${groupCount} ${noun}${groupCount === 1 ? "" : "s"}`)
  }
  parts.push(auditPlansHidden > 0 ? `${auditPlansHidden} audit-plans hidden` : "All chains")
  return parts.join(" · ")
}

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
    readonly executionContext?: OngoingExecutionLookup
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
  const baseScopeText = formatTaskScopeNote(state, overview.counts.auditPlansHidden)
  dom.ticketsScopeNote.textContent = baseScopeText
  dom.tableCount.textContent = String(matching.length)
  dom.tableScopeNote.textContent = baseScopeText

  if (matching.length === 0) {
    renderEmptyOverviewState(dom, state, overview.counts)
    return
  }

  if (state.view === "table") {
    dom.tableView.hidden = false
    if (state.groupBy === "project" || state.groupBy === "tag") {
      const grouped = renderGroupedTaskTable(
        dom.tableBody,
        dom.tableGroupActions,
        matching,
        state,
        callbacks.onSelectTask,
        launcher,
      )
      dom.tableScopeNote.textContent = formatTaskScopeNote(state, overview.counts.auditPlansHidden, grouped.groupCount)
      const noun = state.groupBy === "tag" ? "tag" : "project"
      const extraNote =
        grouped.hiddenGroupsCount > 0
          ? `${grouped.hiddenGroupsCount} more ${noun}${grouped.hiddenGroupsCount === 1 ? "" : "s"} hidden`
          : undefined
      renderPaginationBar(
        dom.tablePager,
        grouped.shownCount,
        grouped.totalCount,
        "tasks",
        state,
        callbacks.onRerender,
        extraNote,
      )
    } else {
      dom.tableGroupActions.replaceChildren()
      dom.tableGroupActions.hidden = true
      const visible = matching.slice(0, state.visibleLimit)
      renderTaskTable(dom.tableBody, visible, state.selectedTaskId, callbacks.onSelectTask, launcher)
      renderPaginationBar(dom.tablePager, visible.length, matching.length, "tasks", state, callbacks.onRerender)
    }
  } else if (state.view === "board") {
    dom.boardView.hidden = false
    renderTaskBoard(
      dom.boardGroupBar,
      dom.boardLanes,
      dom.boardFolds,
      dom.terminalFold,
      dom.terminalSummary,
      dom.terminalGrid,
      matching,
      state,
      callbacks.onSelectTask,
      launcher,
      callbacks.executionContext,
    )
  } else {
    dom.ticketsView.hidden = false
    const result = renderTicketsGrid(
      dom.ticketsView,
      dom.ticketsGrid,
      dom.ticketsGroupActions,
      dom.ticketsPager,
      matching,
      state,
      {
        onSelectTask: callbacks.onSelectTask,
        onChange: callbacks.onRerender,
        launcher,
        ...(callbacks.executionContext ? { executionContext: callbacks.executionContext } : {}),
      },
    )
    if (result.groupCount !== undefined) {
      dom.ticketsScopeNote.textContent = formatTaskScopeNote(
        state,
        overview.counts.auditPlansHidden,
        result.groupCount,
      )
    }
    const isFiltered = matching.length !== overview.counts.active || !state.activeOnly
    dom.ticketsToolbar.hidden = dom.ticketsGroupActions.hidden && !isFiltered
  }
}
