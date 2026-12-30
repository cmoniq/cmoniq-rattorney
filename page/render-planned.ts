import { el, formatWindowRange, makeEmptyIcon } from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskTicket, type TicketExtraPill } from "./render-ticket.js"
import type { TaskOverviewItem } from "./types.js"

function earliestWindowStart(item: TaskOverviewItem): string {
  const first = item.batch?.roomPlan?.windows?.[0]?.start
  return first ?? "9999-12-31T23:59:59.000Z"
}

function nextWindowForTask(item: TaskOverviewItem, nowMs: number): { start: string; end: string } | undefined {
  const windows = item.batch?.roomPlan?.windows
  if (!windows || windows.length === 0) return undefined
  const upcoming = windows.find((win) => {
    const endMs = Date.parse(win.end)
    return !Number.isNaN(endMs) && endMs >= nowMs
  })
  return upcoming ?? windows[0]
}

function makePlannedCell(label: string, value: number, detail: string, tone?: string): HTMLElement {
  const cell = el("div", "lc-cell")
  if (tone) cell.dataset.tone = tone
  cell.appendChild(el("span", "lc-group-label", label))
  cell.appendChild(el("strong", "lc-cell-value", String(value)))
  cell.appendChild(el("span", "lc-small-print", detail))
  return cell
}

function makeSectionPanel(
  title: string,
  subtitle: string,
  items: readonly TaskOverviewItem[],
  tone: string | undefined,
  renderItem: (item: TaskOverviewItem) => HTMLElement,
): HTMLElement {
  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", title)

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  if (tone) {
    const dot = el("span", "lc-dot")
    dot.dataset.tone = tone
    left.appendChild(dot)
  }
  left.appendChild(el("h2", "", title))
  const count = el("span", "lc-count", String(items.length))
  if (tone && items.length > 0) count.dataset.tone = tone
  left.appendChild(count)
  head.appendChild(left)
  head.appendChild(el("span", "lc-small-print", subtitle))
  panel.appendChild(head)

  const body = el("div", "lc-panel-body")
  const grid = el("div", "ticket-grid")
  for (const item of items) {
    grid.appendChild(renderItem(item))
  }
  body.appendChild(grid)
  panel.appendChild(body)
  return panel
}

/** Render the Planned tasks view (5h windows, next week, unscheduled batch, backlog & waiting queue). */
export function renderPlannedView(
  container: HTMLElement,
  scopedTasks: readonly TaskOverviewItem[],
  selectedTaskId: string,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): void {
  container.replaceChildren()
  const nowMs = Date.now()
  const active = scopedTasks.filter((item) => effectiveStatusOf(item) !== "closed")

  const scheduledWindows = active
    .filter((item) => item.batch?.roomPlan?.kind === "windows")
    .sort((a, b) => {
      const aReady = a.batch?.readyNow ? 0 : 1
      const bReady = b.batch?.readyNow ? 0 : 1
      if (aReady !== bReady) return aReady - bReady
      return earliestWindowStart(a).localeCompare(earliestWindowStart(b))
    })

  const readyWindowCount = scheduledWindows.filter((item) => item.batch?.readyNow).length

  const nextWeek = active
    .filter((item) => item.batch?.roomPlan?.kind === "next-week")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const unplannedBatch = active
    .filter((item) => {
      if (!item.batch) return false
      const kind = item.batch.roomPlan?.kind
      return kind !== "windows" && kind !== "next-week"
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const backlogAndWaiting = active
    .filter((item) => {
      if (item.batch) return false
      const effective = effectiveStatusOf(item)
      return effective === "backlog" || effective === "waiting"
    })
    .sort((a, b) => {
      const aEff = effectiveStatusOf(a)
      const bEff = effectiveStatusOf(b)
      if (aEff !== bEff) return aEff === "waiting" ? -1 : 1
      return b.updatedAt.localeCompare(a.updatedAt)
    })

  const summary = el("div", "analytics-kpis")
  summary.appendChild(
    makePlannedCell(
      "5h Windows",
      scheduledWindows.length,
      readyWindowCount > 0 ? `${readyWindowCount} runnable now` : "Scheduled batch windows",
      readyWindowCount > 0 ? "good" : "open",
    ),
  )
  summary.appendChild(makePlannedCell("Next week", nextWeek.length, "Deferred until weekly reset", nextWeek.length > 0 ? "warn" : undefined))
  summary.appendChild(
    makePlannedCell(
      "Unscheduled batch",
      unplannedBatch.length,
      "Missing or unknown quota room",
      unplannedBatch.length > 0 ? "other" : undefined,
    ),
  )
  summary.appendChild(
    makePlannedCell(
      "Backlog & waiting",
      backlogAndWaiting.length,
      "Parked or blocked by predecessors",
      backlogAndWaiting.length > 0 ? "open" : undefined,
    ),
  )
  container.appendChild(summary)

  const totalPlanned = scheduledWindows.length + nextWeek.length + unplannedBatch.length + backlogAndWaiting.length
  if (totalPlanned === 0) {
    const empty = el("section", "lc-empty-state")
    empty.appendChild(makeEmptyIcon())
    empty.appendChild(el("h2", "", "No planned or queued tasks"))
    empty.appendChild(
      el(
        "p",
        "lc-small-print",
        "No active tasks currently carry a batch schedule, sit in backlog, or wait on predecessors under the current scope filters.",
      ),
    )
    container.appendChild(empty)
    return
  }

  if (scheduledWindows.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Scheduled in 5h windows",
        `${readyWindowCount} ready now · sorted by earliest run window`,
        scheduledWindows,
        readyWindowCount > 0 ? "good" : "open",
        (item) => {
          const win = nextWindowForTask(item, nowMs)
          const extraPill: TicketExtraPill = item.batch?.readyNow
            ? { key: "Plan", value: "Now", tone: "good" }
            : { key: "Plan", value: `${item.batch?.roomPlan?.windows?.length ?? 0} win` }
          return renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            extraPill,
            launcher,
            extraChip: win
              ? {
                  label: item.batch?.readyNow ? "Active window" : "Next window",
                  text: formatWindowRange(win.start, win.end),
                  tone: item.batch?.readyNow ? "good" : "open",
                }
              : undefined,
            onSelectTask,
          })
        },
      ),
    )
  }

  if (nextWeek.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Planned for next week",
        "Queued for the next weekly subscription reset",
        nextWeek,
        "warn",
        (item) =>
          renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            extraPill: { key: "Plan", value: "Next wk", tone: "quiet" },
            launcher,
            extraChip: item.batch?.roomPlan?.reason
              ? { label: "Plan", text: item.batch.roomPlan.reason, tone: "warn" }
              : { label: "Plan", text: "Next week", tone: "warn" },
            onSelectTask,
          }),
      ),
    )
  }

  if (unplannedBatch.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Unscheduled batch tasks",
        "Batch tasks without a confirmed room plan window",
        unplannedBatch,
        "other",
        (item) => {
          const kind = item.batch?.roomPlan?.kind ?? "unplanned"
          return renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            extraPill: { key: "Plan", value: kind === "unconfigured-model" ? "No model" : kind, tone: "quiet" },
            launcher,
            extraChip: item.batch?.roomPlan?.reason
              ? { label: "Room", text: item.batch.roomPlan.reason, tone: "other" }
              : undefined,
            onSelectTask,
          })
        },
      ),
    )
  }

  if (backlogAndWaiting.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Backlog & waiting queue",
        "Non-batch waiting tasks (predecessors) and parked backlog tasks",
        backlogAndWaiting,
        "open",
        (item) =>
          renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            launcher,
            onSelectTask,
          }),
      ),
    )
  }
}
