import { el, toneForStatus } from "./element.js"
import { isTerminalTaskStatus, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskTicket } from "./render-ticket.js"
import type { TaskOverviewItem, TaskStatus } from "./types.js"

const ACTIVE_LANES: readonly (readonly [TaskStatus, string])[] = [
  ["blocked", "Blocked"],
  ["ongoing", "Ongoing"],
  ["open", "Open"],
  ["backlog", "Backlog"],
]

/** Render the Status Board lanes using Reqcoon-style cardstock tickets. */
export function renderTaskBoard(
  lanesContainer: HTMLElement,
  terminalFold: HTMLDetailsElement,
  terminalSummary: HTMLElement,
  terminalGrid: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): void {
  lanesContainer.replaceChildren()
  const nowMs = Date.now()

  for (const [status, title] of ACTIVE_LANES) {
    const laneTasks = tasks.filter((item) => item.status === status)
    const panel = el("section", "lc-panel")
    panel.setAttribute("aria-label", `${title} tasks`)

    const head = el("div", "lc-panel-head")
    const titleWrap = el("div", "chip-row")
    const dot = el("span", "lc-dot")
    dot.dataset.tone = toneForStatus(status)
    titleWrap.appendChild(dot)
    titleWrap.appendChild(el("h2", "", title))
    head.appendChild(titleWrap)
    const count = el("span", "lc-count", String(laneTasks.length))
    if (laneTasks.length > 0) count.dataset.tone = toneForStatus(status)
    head.appendChild(count)
    panel.appendChild(head)

    const body = el("div", "lc-panel-body board-lane-body")
    if (laneTasks.length === 0) {
      body.appendChild(el("p", "lc-small-print", `No ${title.toLowerCase()} tasks.`))
    } else {
      const visible = laneTasks.slice(0, state.visibleLimit)
      for (const item of visible) {
        body.appendChild(
          renderTaskTicket(item, {
            selectedTaskId: state.selectedTaskId,
            nowMs,
            launcher: item.isReady ? launcher : undefined,
            onSelectTask,
          }),
        )
      }
      if (laneTasks.length > visible.length) {
        body.appendChild(
          el("p", "lc-small-print", `Showing first ${visible.length} of ${laneTasks.length} ${title.toLowerCase()} tasks.`),
        )
      }
    }
    panel.appendChild(body)
    lanesContainer.appendChild(panel)
  }

  const terminalTasks = tasks.filter((item) => isTerminalTaskStatus(item.status))
  terminalGrid.replaceChildren()
  if (terminalTasks.length === 0) {
    terminalFold.hidden = true
    return
  }

  terminalFold.hidden = false
  const visibleTerminal = terminalTasks.slice(0, state.visibleLimit)
  terminalSummary.textContent =
    terminalTasks.length > visibleTerminal.length
      ? `Closed tasks (showing ${visibleTerminal.length} of ${terminalTasks.length} — open Closed view for full history)`
      : `Closed tasks (${terminalTasks.length} resolved / closed)`

  const explicitlyFilteringTerminal = [...state.statuses].some((status) => isTerminalTaskStatus(status))
  if (explicitlyFilteringTerminal) terminalFold.open = true

  for (const item of visibleTerminal) {
    terminalGrid.appendChild(
      renderTaskTicket(item, {
        selectedTaskId: state.selectedTaskId,
        nowMs,
        timestampMode: "closed",
        onSelectTask,
      }),
    )
  }
}
