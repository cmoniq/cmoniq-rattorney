import { el, formatDurationHours } from "./element.js"
import { DEFAULT_VISIBLE_LIMIT, isTerminalTaskStatus, type FilterState } from "./filters.js"
import { renderTaskTicket } from "./render-ticket.js"
import type { TaskOverviewItem, TaskStatus } from "./types.js"

const CLOSED_STATUSES: readonly (readonly [TaskStatus, string, string | undefined])[] = [
  ["resolved", "Resolved", "good"],
  ["declined", "Declined", "other"],
  ["dropped", "Dropped", "other"],
  ["superseded", "Superseded", "other"],
]

function closedTimestamp(item: TaskOverviewItem): string {
  return item.closedAt ?? item.updatedAt
}

function medianCycleHours(items: readonly TaskOverviewItem[]): number | null {
  const durations: number[] = []
  for (const item of items) {
    if (!item.closedAt) continue
    const start = Date.parse(item.createdAt)
    const end = Date.parse(item.closedAt)
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) continue
    durations.push((end - start) / 3_600_000)
  }
  if (durations.length === 0) return null
  durations.sort((a, b) => a - b)
  const mid = Math.floor(durations.length / 2)
  return durations.length % 2 === 1 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2
}

/** Render the Recently Closed tasks view sorted newest-first by `closedAt`. */
export function renderClosedView(
  container: HTMLElement,
  scopedTasks: readonly TaskOverviewItem[],
  state: FilterState,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onChange: () => void
  },
): void {
  container.replaceChildren()
  const nowMs = Date.now()
  const allClosed = scopedTasks
    .filter((item) => isTerminalTaskStatus(item.status))
    .sort((a, b) => closedTimestamp(b).localeCompare(closedTimestamp(a)))

  const byStatus: Record<string, number> = { resolved: 0, declined: 0, dropped: 0, superseded: 0 }
  for (const item of allClosed) {
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1
  }

  const filtered = state.closedStatusFilter
    ? allClosed.filter((item) => item.status === state.closedStatusFilter)
    : allClosed

  const medianHours = medianCycleHours(filtered)

  const summary = el("div", "analytics-kpis")
  const totalCell = el("div", "lc-cell")
  totalCell.appendChild(el("span", "lc-group-label", "Closed tasks"))
  totalCell.appendChild(el("strong", "lc-cell-value", String(allClosed.length)))
  totalCell.appendChild(el("span", "lc-small-print", "Sorted newest closed first"))
  summary.appendChild(totalCell)

  const resolvedCell = el("div", "lc-cell")
  resolvedCell.dataset.tone = "good"
  resolvedCell.appendChild(el("span", "lc-group-label", "Completed"))
  resolvedCell.appendChild(el("strong", "lc-cell-value", String(byStatus.resolved)))
  const pct = allClosed.length > 0 ? Math.round((byStatus.resolved / allClosed.length) * 100) : 0
  resolvedCell.appendChild(el("span", "lc-small-print", `${pct}% of closed tasks`))
  summary.appendChild(resolvedCell)

  const otherCount = byStatus.declined + byStatus.dropped + byStatus.superseded
  const otherCell = el("div", "lc-cell")
  otherCell.appendChild(el("span", "lc-group-label", "Declined / Dropped / Superseded"))
  otherCell.appendChild(el("strong", "lc-cell-value", String(otherCount)))
  otherCell.appendChild(
    el("span", "lc-small-print", `${byStatus.declined} dec · ${byStatus.dropped} drop · ${byStatus.superseded} sup`),
  )
  summary.appendChild(otherCell)

  const cycleCell = el("div", "lc-cell")
  cycleCell.dataset.tone = "open"
  cycleCell.appendChild(el("span", "lc-group-label", "Median cycle time"))
  cycleCell.appendChild(el("strong", "lc-cell-value", formatDurationHours(medianHours)))
  cycleCell.appendChild(el("span", "lc-small-print", "Created to closed"))
  summary.appendChild(cycleCell)
  container.appendChild(summary)

  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", "Recently closed tasks")

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  left.appendChild(el("h2", "", "Closed last"))
  left.appendChild(el("span", "lc-count", String(filtered.length)))
  head.appendChild(left)

  const pills = el("div", "chip-row")
  const makePill = (label: string, status: TaskStatus | "", count: number): HTMLButtonElement => {
    const btn = el("button", "lc-choice-pill")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(state.closedStatusFilter === status))
    btn.appendChild(document.createTextNode(`${label} `))
    btn.appendChild(el("span", "lc-mono", String(count)))
    btn.addEventListener("click", () => {
      state.closedStatusFilter = status
      state.visibleLimit = DEFAULT_VISIBLE_LIMIT
      callbacks.onChange()
    })
    return btn
  }
  pills.appendChild(makePill("All", "", allClosed.length))
  for (const [status, label] of CLOSED_STATUSES) {
    if (byStatus[status] > 0 || state.closedStatusFilter === status) {
      pills.appendChild(makePill(label, status, byStatus[status]))
    }
  }
  head.appendChild(pills)
  panel.appendChild(head)

  const body = el("div", "lc-panel-body")
  if (filtered.length === 0) {
    body.appendChild(el("p", "lc-small-print", "No closed tasks match the current scope filters."))
  } else {
    const visible = filtered.slice(0, state.visibleLimit)
    const grid = el("div", "ticket-grid")
    for (const item of visible) {
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          timestampMode: "closed",
          onSelectTask: callbacks.onSelectTask,
        }),
      )
    }
    body.appendChild(grid)

    if (filtered.length > visible.length) {
      const remaining = filtered.length - visible.length
      const pager = el("div", "pagination-bar")
      pager.appendChild(
        el("span", "lc-small-print", `Showing ${visible.length} of ${filtered.length} closed tasks`),
      )
      const actions = el("div", "chip-row")
      const moreBtn = el(
        "button",
        "lc-button lc-button-small",
        `Show ${Math.min(DEFAULT_VISIBLE_LIMIT, remaining)} more`,
      )
      moreBtn.type = "button"
      moreBtn.addEventListener("click", () => {
        state.visibleLimit += DEFAULT_VISIBLE_LIMIT
        callbacks.onChange()
      })
      actions.appendChild(moreBtn)

      const allBtn = el("button", "lc-text-button", `Show all ${filtered.length}`)
      allBtn.type = "button"
      allBtn.addEventListener("click", () => {
        state.visibleLimit = filtered.length
        callbacks.onChange()
      })
      actions.appendChild(allBtn)
      pager.appendChild(actions)
      body.appendChild(pager)
    }
  }

  panel.appendChild(body)
  container.appendChild(panel)
}
