import { el } from "./element.js"
import { DEFAULT_VISIBLE_LIMIT, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import {
  groupTasksByProject,
  setAllProjectsCollapsed,
  sliceGroupedTasks,
  toneForTaskProjectGroup,
} from "./project-groups.js"
import { groupTasksByTag } from "./tag-groups.js"
import {
  makeExpandCollapseButton,
  makeProjectFoldCard,
  makeTaskGroupTally,
  syncExpandCollapseButton,
  syncFoldCardsOpenState,
} from "./render-project-group.js"
import { renderTaskTicket } from "./render-ticket.js"
import type { TaskOverviewItem } from "./types.js"

/** Render pagination controls ("Show 60 more" / "Show all") when a task list exceeds `visibleLimit`. */
export function renderPaginationBar(
  container: HTMLElement,
  shownCount: number,
  totalCount: number,
  label: string,
  state: FilterState,
  onChange: () => void,
  extraNote?: string,
): void {
  container.replaceChildren()
  if (totalCount <= shownCount) {
    container.hidden = true
    return
  }
  container.hidden = false
  const remaining = totalCount - shownCount
  const summary = extraNote
    ? `Showing ${shownCount} of ${totalCount} ${label} (${extraNote})`
    : `Showing ${shownCount} of ${totalCount} ${label}`
  container.appendChild(el("span", "lc-small-print", summary))

  const actions = el("div", "chip-row")
  const moreBtn = el(
    "button",
    "lc-button lc-button-small",
    `Show ${Math.min(DEFAULT_VISIBLE_LIMIT, remaining)} more`,
  )
  moreBtn.type = "button"
  moreBtn.addEventListener("click", () => {
    state.visibleLimit += DEFAULT_VISIBLE_LIMIT
    onChange()
  })
  actions.appendChild(moreBtn)

  const allBtn = el("button", "lc-text-button", `Show all ${totalCount}`)
  allBtn.type = "button"
  allBtn.addEventListener("click", () => {
    state.visibleLimit = totalCount
    onChange()
  })
  actions.appendChild(allBtn)
  container.appendChild(actions)
}

/** Render the paginated Reqcoon-style Tickets grid view (flat or grouped by project/tag). */
export function renderTicketsGrid(
  ticketsView: HTMLElement,
  gridContainer: HTMLElement,
  groupActionsContainer: HTMLElement,
  pagerContainer: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onChange: () => void
    readonly launcher?: TaskLaunchController
  },
): { readonly groupCount?: number; readonly projectCount?: number } {
  gridContainer.replaceChildren()
  groupActionsContainer.replaceChildren()
  const nowMs = Date.now()

  if (state.groupBy !== "project" && state.groupBy !== "tag") {
    ticketsView.classList.remove("is-grouped-projects")
    gridContainer.className = "ticket-grid"
    groupActionsContainer.hidden = true

    const visible = tasks.slice(0, state.visibleLimit)
    for (const item of visible) {
      gridContainer.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          launcher: callbacks.launcher,
          onSelectTask: callbacks.onSelectTask,
        }),
      )
    }
    renderPaginationBar(pagerContainer, visible.length, tasks.length, "tasks", state, callbacks.onChange)
    return {}
  }

  ticketsView.classList.add("is-grouped-projects")
  gridContainer.className = "project-groups-stack"

  const byTag = state.groupBy === "tag"
  const collapsedSet = byTag ? state.collapsedTags : state.collapsedProjects
  const groupNoun = byTag ? "tag" : "project"
  const allGroups = byTag ? groupTasksByTag(tasks, state.sort, "tasks") : groupTasksByProject(tasks, state.sort, "tasks")
  const sliced = sliceGroupedTasks(allGroups, state.visibleLimit)
  const visibleGroups = sliced.groups.map((entry) => entry.group.project)

  let toggleAllBtn: HTMLButtonElement | undefined
  if (visibleGroups.length > 1) {
    toggleAllBtn = makeExpandCollapseButton(visibleGroups, collapsedSet, (shouldCollapse) => {
      setAllProjectsCollapsed(visibleGroups, collapsedSet, shouldCollapse)
      syncFoldCardsOpenState(gridContainer, collapsedSet)
      if (toggleAllBtn !== undefined) {
        syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
      }
    })
    groupActionsContainer.appendChild(toggleAllBtn)
    groupActionsContainer.hidden = false
  } else {
    groupActionsContainer.hidden = true
  }

  for (const { group, visibleTasks, totalInGroup } of sliced.groups) {
    const body = el("div", "project-group-content")
    const grid = el("div", "ticket-grid")
    for (const item of visibleTasks) {
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          launcher: callbacks.launcher,
          onSelectTask: callbacks.onSelectTask,
        }),
      )
    }
    body.appendChild(grid)
    if (visibleTasks.length < totalInGroup) {
      body.appendChild(
        el(
          "p",
          "lc-small-print",
          `Showing ${visibleTasks.length} of ${totalInGroup} tasks in ${group.project} — use "Show more" below.`,
        ),
      )
    }

    const countLabel = visibleTasks.length < totalInGroup ? `${visibleTasks.length}/${totalInGroup}` : String(totalInGroup)
    gridContainer.appendChild(
      makeProjectFoldCard({
        project: group.project,
        headingTag: "h3",
        countLabel,
        tone: toneForTaskProjectGroup(group, "tasks"),
        tally: makeTaskGroupTally(group, "tasks"),
        isCollapsed: collapsedSet.has(group.project),
        body,
        onToggle: (collapsed) => {
          if (collapsed) collapsedSet.add(group.project)
          else collapsedSet.delete(group.project)
          if (toggleAllBtn !== undefined) {
            syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
          }
        },
      }),
    )
  }

  const extraNote =
    sliced.hiddenGroupsCount > 0
      ? `${sliced.hiddenGroupsCount} more ${groupNoun}${sliced.hiddenGroupsCount === 1 ? "" : "s"} hidden`
      : undefined
  renderPaginationBar(pagerContainer, sliced.shownCount, sliced.totalCount, "tasks", state, callbacks.onChange, extraNote)
  return { groupCount: allGroups.length, projectCount: allGroups.length }
}
