import { el } from "./element.js"
import { DEFAULT_VISIBLE_LIMIT, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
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
): void {
  container.replaceChildren()
  if (totalCount <= shownCount) {
    container.hidden = true
    return
  }
  container.hidden = false
  const remaining = totalCount - shownCount
  container.appendChild(el("span", "lc-small-print", `Showing ${shownCount} of ${totalCount} ${label}`))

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

/** Render the paginated Reqcoon-style Tickets grid view. */
export function renderTicketsGrid(
  gridContainer: HTMLElement,
  pagerContainer: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onChange: () => void
    readonly launcher?: TaskLaunchController
  },
): void {
  gridContainer.replaceChildren()
  const nowMs = Date.now()
  const visible = tasks.slice(0, state.visibleLimit)
  for (const item of visible) {
    gridContainer.appendChild(
      renderTaskTicket(item, {
        selectedTaskId: state.selectedTaskId,
        nowMs,
        launcher: item.isReady ? callbacks.launcher : undefined,
        onSelectTask: callbacks.onSelectTask,
      }),
    )
  }
  renderPaginationBar(pagerContainer, visible.length, tasks.length, "tasks", state, callbacks.onChange)
}
