import { el, formatHandoffAfter, formatWindowRange, makeEmptyIcon, parseHandoffAfterEpochMs } from "./element.js"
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

function handoffEpochMs(item: TaskOverviewItem): number {
  return parseHandoffAfterEpochMs(item.handoff?.after) ?? Number.POSITIVE_INFINITY
}

function wakeUpEpochMs(item: TaskOverviewItem): number {
  return parseHandoffAfterEpochMs(item.wakeUp?.snoozedUntil ?? item.wakeUp?.after) ?? Number.POSITIVE_INFINITY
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
  sectionKey?: string,
): HTMLElement {
  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", title)
  if (sectionKey) panel.dataset.plannedSection = sectionKey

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

/**
 * Render `Delivery → Planned` chronologically (`SRQ-RAT-212`):
 * timed `handoff.after` tasks (soonest first), `wakeUp` triggers (soonest first),
 * `quotapus` 5h windows, next week, unscheduled batch, waiting on predecessors, and folded parked backlog.
 */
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
  const shownIds = new Set<string>()

  const timedHandoffs = active
    .filter((item) => Boolean(item.handoff?.after))
    .sort((a, b) => {
      const diff = handoffEpochMs(a) - handoffEpochMs(b)
      if (diff !== 0) return diff
      return b.updatedAt.localeCompare(a.updatedAt)
    })
  for (const item of timedHandoffs) shownIds.add(item.id)
  const dueHandoffCount = timedHandoffs.filter((item) => handoffEpochMs(item) <= nowMs).length

  const wakeUpTasks = active
    .filter((item) => !shownIds.has(item.id) && Boolean(item.wakeUp))
    .sort((a, b) => {
      const diff = wakeUpEpochMs(a) - wakeUpEpochMs(b)
      if (diff !== 0) return diff
      return b.updatedAt.localeCompare(a.updatedAt)
    })
  for (const item of wakeUpTasks) shownIds.add(item.id)

  const scheduledWindows = active
    .filter((item) => !shownIds.has(item.id) && item.batch?.roomPlan?.kind === "windows")
    .sort((a, b) => {
      const aReady = a.batch?.readyNow ? 0 : 1
      const bReady = b.batch?.readyNow ? 0 : 1
      if (aReady !== bReady) return aReady - bReady
      return earliestWindowStart(a).localeCompare(earliestWindowStart(b))
    })
  for (const item of scheduledWindows) shownIds.add(item.id)
  const readyWindowCount = scheduledWindows.filter((item) => item.batch?.readyNow).length

  const nextWeek = active
    .filter((item) => !shownIds.has(item.id) && item.batch?.roomPlan?.kind === "next-week")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  for (const item of nextWeek) shownIds.add(item.id)

  const unplannedBatch = active
    .filter((item) => !shownIds.has(item.id) && Boolean(item.batch))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  for (const item of unplannedBatch) shownIds.add(item.id)

  const waitingOnPredecessors = active
    .filter((item) => !shownIds.has(item.id) && effectiveStatusOf(item) === "waiting")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  for (const item of waitingOnPredecessors) shownIds.add(item.id)

  const parkedBacklog = active
    .filter((item) => !shownIds.has(item.id) && effectiveStatusOf(item) === "backlog")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const nextHandoffFmt = timedHandoffs.length > 0 ? formatHandoffAfter(timedHandoffs[0]?.handoff?.after, nowMs) : undefined
  const summary = el("div", "analytics-kpis")
  summary.appendChild(
    makePlannedCell(
      "Timed handoffs",
      timedHandoffs.length,
      dueHandoffCount > 0
        ? `${dueHandoffCount} due now`
        : nextHandoffFmt
          ? `Next ${nextHandoffFmt.short}`
          : "Scheduled handoff.after",
      dueHandoffCount > 0 ? "good" : timedHandoffs.length > 0 ? "open" : undefined,
    ),
  )
  summary.appendChild(
    makePlannedCell(
      "Wake-up triggers",
      wakeUpTasks.length,
      "Snoozed, dated, or cue-triggered",
      wakeUpTasks.length > 0 ? "other" : undefined,
    ),
  )
  summary.appendChild(
    makePlannedCell(
      "5h Windows",
      scheduledWindows.length,
      readyWindowCount > 0 ? `${readyWindowCount} runnable now` : "Scheduled batch windows",
      readyWindowCount > 0 ? "good" : scheduledWindows.length > 0 ? "open" : undefined,
    ),
  )
  summary.appendChild(
    makePlannedCell(
      "Next week & waiting",
      nextWeek.length + unplannedBatch.length + waitingOnPredecessors.length,
      parkedBacklog.length > 0 ? `${parkedBacklog.length} parked in backlog` : "Deferred or waiting on predecessors",
      nextWeek.length > 0 ? "warn" : waitingOnPredecessors.length > 0 ? "open" : undefined,
    ),
  )
  container.appendChild(summary)

  const totalPlanned =
    timedHandoffs.length +
    wakeUpTasks.length +
    scheduledWindows.length +
    nextWeek.length +
    unplannedBatch.length +
    waitingOnPredecessors.length +
    parkedBacklog.length

  if (totalPlanned === 0) {
    const empty = el("section", "lc-empty-state")
    empty.appendChild(makeEmptyIcon())
    empty.appendChild(el("h2", "", "No planned or scheduled tasks"))
    empty.appendChild(
      el(
        "p",
        "lc-small-print",
        "No active tasks currently carry a timed handoff, wake-up trigger, batch schedule, or predecessor wait under the current scope filters.",
      ),
    )
    container.appendChild(empty)
    return
  }

  if (timedHandoffs.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Timed handoffs",
        "Sorted soonest handoff.after first",
        timedHandoffs,
        dueHandoffCount > 0 ? "good" : "open",
        (item) => {
          const fmt = formatHandoffAfter(item.handoff?.after, nowMs)
          return renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            launcher,
            extraChip: fmt
              ? { label: "Resume", text: fmt.full, tone: fmt.due ? "good" : "open" }
              : undefined,
            onSelectTask,
          })
        },
        "timed-handoffs",
      ),
    )
  }

  if (wakeUpTasks.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Wake-up triggers",
        "Sorted soonest snooze or wake-up date first",
        wakeUpTasks,
        "other",
        (item) => {
          const wake = item.wakeUp!
          const pillValue = wake.snoozedUntil ?? wake.after ?? "Cue"
          const cueLabel = wake.cue
            ? [
                ...(wake.cue.keywords ?? []),
                ...(wake.cue.paths ?? []),
                ...(wake.cue.commands ?? []),
                ...(wake.cue.projects ?? []),
              ]
                .slice(0, 2)
                .join(", ") || "event cue"
            : "event cue"
          const chipText = wake.snoozedUntil
            ? `snoozed until ${wake.snoozedUntil}`
            : wake.after
              ? `after ${wake.after}`
              : cueLabel
          return renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            extraPill: { key: wake.snoozedUntil ? "Snooze" : "Wake", value: pillValue, tone: "quiet" },
            launcher,
            extraChip: { label: "Wake", text: chipText, tone: "other" },
            onSelectTask,
          })
        },
        "wake-up",
      ),
    )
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
        "windows",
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
        "next-week",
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
        "unplanned-batch",
      ),
    )
  }

  if (waitingOnPredecessors.length > 0) {
    container.appendChild(
      makeSectionPanel(
        "Waiting on predecessors",
        "Waiting for upstream tasks to resolve",
        waitingOnPredecessors,
        "open",
        (item) =>
          renderTaskTicket(item, {
            selectedTaskId,
            nowMs,
            launcher,
            onSelectTask,
          }),
        "predecessors",
      ),
    )
  }

  if (parkedBacklog.length > 0) {
    const fold = el("details", "lc-fold-card task-status-fold lc-attn-quiet")
    fold.dataset.plannedFold = "backlog"
    const foldSummary = el("summary", "task-status-fold-summary")
    const left = el("span", "chip-row")
    left.appendChild(el("strong", "", "Parked backlog"))
    left.appendChild(el("span", "lc-count", String(parkedBacklog.length)))
    foldSummary.appendChild(left)
    foldSummary.appendChild(el("span", "lc-small-print", "Unscheduled backlog without wake-up triggers"))
    fold.appendChild(foldSummary)
    const body = el("div", "lc-fold-card-body")
    const grid = el("div", "ticket-grid")
    for (const item of parkedBacklog) {
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId,
          nowMs,
          launcher,
          onSelectTask,
        }),
      )
    }
    body.appendChild(grid)
    fold.appendChild(body)
    container.appendChild(fold)
  }
}
