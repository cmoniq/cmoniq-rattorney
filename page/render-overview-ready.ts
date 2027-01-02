import { el } from "./element.js"
import type { OverviewCallbacks } from "./render-overview.js"
import { makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import { deriveTaskVisualState, makeTaskStatePill } from "./task-state-presentation.js"
import type { TaskOverviewItem } from "./types.js"

const MAX_OVERVIEW_READY = 3

/** Sort ready/human-handoff tasks prioritizing tasks targeted at `localHost` and agent handoffs. */
export function compareReadyForHost(localHost: string | undefined): (a: TaskOverviewItem, b: TaskOverviewItem) => number {
  const normalized = localHost?.trim()
  const score = (task: TaskOverviewItem): number => {
    const targetHost = task.handoff?.host ?? task.delivery?.host
    const hostScore = !targetHost ? 1 : normalized && targetHost === normalized ? 0 : 2
    const agentHandoffBoost = task.handoff?.to === "agent" ? 0 : 1
    return hostScore * 10 + agentHandoffBoost
  }
  return (a, b) => score(a) - score(b) || b.updatedAt.localeCompare(a.updatedAt)
}

/** Render `Ready to start` as compact perforated cardstock mini-tickets (`lc-rat-ticket is-ready`, zero tags). */
export function renderOverviewReadyZone(
  readyTasks: readonly TaskOverviewItem[],
  callbacks: OverviewCallbacks,
): HTMLElement {
  const group = el("section", "overview-column-group")
  group.dataset.overviewSection = "ready"
  group.setAttribute("aria-label", "Ready tasks to start")

  const allTasksBtn = el("button", "lc-text-button", "All tasks →")
  allTasksBtn.type = "button"
  allTasksBtn.addEventListener("click", () => callbacks.onOpenTasksFilter(readyTasks.length > 0 ? "open" : "all"))
  group.appendChild(makeOverviewSectionHead({ title: "Ready to start", count: readyTasks.length, action: allTasksBtn }))

  const stack = el("div", "overview-card-stack is-tight")
  if (readyTasks.length === 0) {
    stack.appendChild(el("p", "lc-small-print", "No open tasks ready to start right now."))
  } else {
    for (const task of readyTasks.slice(0, MAX_OVERVIEW_READY)) {
      const visualState = deriveTaskVisualState(task)
      const ticket = el("article", "lc-rat-ticket is-ready")
      ticket.dataset.taskId = task.id
      ticket.dataset.taskState = visualState

      const body = el("div", "lc-rat-ticket-body")
      const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", task.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      body.appendChild(titleBtn)

      const meta = el("div", "lc-rat-ticket-meta")
      meta.appendChild(makeTaskStatePill(visualState))
      meta.appendChild(el("span", "lc-mono", task.shortId))
      const tailParts = [task.project]
      if (task.handoff?.to === "agent") {
        tailParts.push(task.handoff.host ? `@ ${task.handoff.host}` : "agent handoff")
      } else if (task.batch) {
        tailParts.push(`batch · ${task.batch.model}`)
      }
      meta.appendChild(el("span", "", `· ${tailParts.join(" · ")}`))
      body.appendChild(meta)
      ticket.appendChild(body)

      const stub = el("div", "lc-rat-ticket-stub")
      const launchBtn = el("button", "lc-button lc-button-small", "Launch")
      launchBtn.type = "button"
      launchBtn.dataset.action = "overview-launch"
      launchBtn.addEventListener("click", () => callbacks.onLaunchTask(task))
      stub.appendChild(launchBtn)
      ticket.appendChild(stub)
      stack.appendChild(ticket)
    }

    if (readyTasks.length > MAX_OVERVIEW_READY) {
      const moreRow = el("div", "chip-row overview-overflow-row")
      const moreBtn = el("button", "lc-text-button", `View all ${readyTasks.length} open tasks →`)
      moreBtn.type = "button"
      moreBtn.addEventListener("click", () => callbacks.onOpenTasksFilter("open"))
      moreRow.appendChild(moreBtn)
      stack.appendChild(moreRow)
    }
  }
  group.appendChild(stack)
  return group
}
