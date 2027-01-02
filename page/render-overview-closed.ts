import { el, formatRelativeTime } from "./element.js"
import type { OverviewCallbacks } from "./render-overview.js"
import { makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import { deriveTaskVisualState, makeTaskStatePill } from "./task-state-presentation.js"
import type { TaskOverviewItem } from "./types.js"

const MAX_OVERVIEW_CLOSED = 3

/** Canonical closing timestamp used to sort recently closed tasks newest-first. */
export function closedTimestampOf(task: TaskOverviewItem): string {
  return task.closedAt ?? task.updatedAt
}

/** Sort closed tasks newest-first by `closedAt` (falling back to `updatedAt`). */
export function compareRecentlyClosed(a: TaskOverviewItem, b: TaskOverviewItem): number {
  return closedTimestampOf(b).localeCompare(closedTimestampOf(a)) || a.id.localeCompare(b.id)
}

/** Render `Last closed` under `Running now` as compact perforated cardstock mini-tickets (`lc-rat-ticket is-ready`). */
export function renderOverviewClosedZone(
  closedTasks: readonly TaskOverviewItem[],
  nowMs: number,
  callbacks: OverviewCallbacks,
): HTMLElement {
  const group = el("section", "overview-column-group")
  group.dataset.overviewSection = "last-closed"
  group.setAttribute("aria-label", "Recently closed tasks")

  const allClosedBtn = el("button", "lc-text-button", "All closed →")
  allClosedBtn.type = "button"
  allClosedBtn.dataset.action = "overview-all-closed"
  allClosedBtn.addEventListener("click", () => callbacks.onSwitchView("closed"))
  group.appendChild(makeOverviewSectionHead({ title: "Last closed", count: closedTasks.length, action: allClosedBtn }))

  const stack = el("div", "overview-card-stack is-tight")
  if (closedTasks.length === 0) {
    stack.appendChild(el("p", "lc-small-print", "No closed tasks yet."))
  } else {
    for (const task of closedTasks.slice(0, MAX_OVERVIEW_CLOSED)) {
      const visualState = deriveTaskVisualState(task)
      const ticket = el("article", "lc-rat-ticket is-ready")
      ticket.dataset.taskId = task.id
      ticket.dataset.taskState = visualState
      ticket.dataset.closedStatus = task.status

      const body = el("div", "lc-rat-ticket-body")
      const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", task.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      body.appendChild(titleBtn)

      const meta = el("div", "lc-rat-ticket-meta")
      meta.appendChild(makeTaskStatePill(visualState))
      meta.appendChild(el("span", "lc-mono", task.shortId))
      const tailParts = [task.project, formatRelativeTime(closedTimestampOf(task), nowMs)].filter(
        (part): part is string => Boolean(part),
      )
      meta.appendChild(el("span", "", `· ${tailParts.join(" · ")}`))
      body.appendChild(meta)
      ticket.appendChild(body)

      const stub = el("div", "lc-rat-ticket-stub")
      const detailsBtn = el("button", "lc-button lc-button-small", "Details")
      detailsBtn.type = "button"
      detailsBtn.dataset.action = "overview-closed-details"
      detailsBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      stub.appendChild(detailsBtn)
      ticket.appendChild(stub)
      stack.appendChild(ticket)
    }

    if (closedTasks.length > MAX_OVERVIEW_CLOSED) {
      const moreRow = el("div", "chip-row overview-overflow-row")
      const moreBtn = el("button", "lc-text-button", `View all ${closedTasks.length} closed tasks →`)
      moreBtn.type = "button"
      moreBtn.dataset.action = "overview-more-closed"
      moreBtn.addEventListener("click", () => callbacks.onSwitchView("closed"))
      moreRow.appendChild(moreBtn)
      stack.appendChild(moreRow)
    }
  }
  group.appendChild(stack)
  return group
}
