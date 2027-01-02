import { makeCockpitLink, sessionStudioUrl } from "./cockpit-urls.js"
import {
  el,
  formatDurationHours,
  formatRelativeTime,
  formatTimestamp,
  makeLoadingState,
  makeMetaChip,
  makeStatusTag,
  toneForStatus,
} from "./element.js"
import { makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import type { AnalyticsWindow, SiblingCockpits, TaskAnalyticsResponse } from "./types.js"

const WINDOW_CHOICES: readonly (readonly [AnalyticsWindow, string])[] = [
  ["14", "Last 14d"],
  ["30", "Last 30d"],
  ["all", "All time"],
]

function makeMetricCell(label: string, value: string, detail: string, tone?: string): HTMLElement {
  const cell = el("div", "lc-cell")
  if (tone) cell.dataset.tone = tone
  cell.appendChild(el("span", "lc-group-label", label))
  cell.appendChild(el("strong", "lc-cell-value", value))
  cell.appendChild(el("span", "lc-small-print", detail))
  return cell
}

function renderFlowsPanel(data: TaskAnalyticsResponse): HTMLElement {
  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", "Status transition flows")

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  left.appendChild(el("h2", "", "Status transition flows"))
  left.appendChild(el("span", "lc-count", String(data.flows.length)))
  head.appendChild(left)
  head.appendChild(el("span", "lc-small-print", `${data.totalTransitions} transitions`))
  panel.appendChild(head)

  const body = el("div", "lc-panel-body")
  if (data.flows.length === 0) {
    body.appendChild(el("p", "lc-small-print", "No status changes recorded in this time window."))
  } else {
    const list = el("div", "flow-list")
    const maxCount = data.flows[0]!.count
    for (const flow of data.flows) {
      const row = el("div", "flow-row")

      const pair = el("div", "transition-pair")
      pair.appendChild(makeStatusTag(flow.from))
      pair.appendChild(el("span", "lc-mono", "→"))
      pair.appendChild(makeStatusTag(flow.to))
      row.appendChild(pair)

      const bar = el("div", "lc-progress")
      bar.dataset.tone = toneForStatus(flow.to)
      const fill = el("span")
      const widthPct = Math.max(4, Math.round((flow.count / maxCount) * 100))
      fill.style.inlineSize = `${widthPct}%`
      bar.appendChild(fill)
      row.appendChild(bar)

      const sharePct = data.totalTransitions > 0 ? Math.round((flow.count / data.totalTransitions) * 100) : 0
      row.appendChild(el("span", "lc-mono flow-count", `${flow.count} (${sharePct}%)`))
      list.appendChild(row)
    }
    body.appendChild(list)
  }

  panel.appendChild(body)
  return panel
}

function matchesSearchText(query: string, parts: readonly (string | undefined)[]): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return parts.filter(Boolean).join(" ").toLowerCase().includes(needle)
}

function renderChurnPanel(
  data: TaskAnalyticsResponse,
  query: string,
  onSelectTask: (taskId: string) => void,
): HTMLElement {
  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", "Highest-churn tasks")

  const filteredChurn = data.churn.filter((item) =>
    matchesSearchText(query, [item.shortId, item.taskId, item.title, item.project, item.status]),
  )

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  left.appendChild(el("h2", "", "Most status changes"))
  left.appendChild(el("span", "lc-count", String(filteredChurn.length)))
  head.appendChild(left)
  head.appendChild(el("span", "lc-small-print", "Tasks with repeated state hops"))
  panel.appendChild(head)

  const body = el("div", "lc-panel-body")
  if (filteredChurn.length === 0) {
    body.appendChild(el("p", "lc-small-print", "No tasks match in this window."))
  } else {
    const list = el("div", "lc-row-list")
    for (const item of filteredChurn) {
      const row = el("button", "lc-row")
      row.type = "button"

      const main = el("span", "lc-row-main")
      main.appendChild(el("span", "lc-row-name", item.title))
      const detailParts = [
        item.shortId,
        item.project,
        `now ${item.status}`,
        ...(item.blockCount > 0 ? [`${item.blockCount} block${item.blockCount === 1 ? "" : "s"}`] : []),
        ...(item.releaseCount > 0 ? [`${item.releaseCount} release${item.releaseCount === 1 ? "" : "s"}`] : []),
      ]
      main.appendChild(el("span", "lc-row-detail", detailParts.join(" · ")))
      row.appendChild(main)

      row.appendChild(el("span", "lc-row-value", `${item.transitions}×`))
      row.addEventListener("click", () => onSelectTask(item.taskId))
      list.appendChild(row)
    }
    body.appendChild(list)
  }

  panel.appendChild(body)
  return panel
}

function renderDailyTablePanel(data: TaskAnalyticsResponse): HTMLElement {
  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", "Daily status-change velocity")

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  left.appendChild(el("h2", "", "Daily activity"))
  left.appendChild(el("span", "lc-count", `${data.daily.length}d`))
  head.appendChild(left)
  head.appendChild(el("span", "lc-small-print", "UTC calendar days, newest first"))
  panel.appendChild(head)

  const scroll = el("div", "table-scroll")
  const table = el("table", "lc-table")
  const thead = el("thead")
  const htr = el("tr")
  for (const heading of ["Date (UTC)", "Created", "Resolved", "Closed other", "Blocked", "Unblocked", "Transitions"]) {
    const th = el("th", "", heading)
    th.scope = "col"
    htr.appendChild(th)
  }
  thead.appendChild(htr)
  table.appendChild(thead)

  const tbody = el("tbody")
  const newestFirst = [...data.daily].reverse()
  const activeRows = newestFirst.filter(
    (day) =>
      day.created > 0 ||
      day.resolved > 0 ||
      day.closedOther > 0 ||
      day.blocked > 0 ||
      day.unblocked > 0 ||
      day.transitions > 0,
  )
  const displayRows = activeRows.length > 0 ? activeRows : newestFirst.slice(0, 7)

  for (const day of displayRows) {
    const tr = el("tr")
    tr.appendChild(el("td", "lc-mono", day.date))
    tr.appendChild(el("td", "lc-mono", String(day.created)))
    const resTd = el("td")
    if (day.resolved > 0) resTd.appendChild(makeMetaChip(String(day.resolved), "good"))
    else resTd.appendChild(el("span", "lc-mono", "0"))
    tr.appendChild(resTd)
    tr.appendChild(el("td", "lc-mono", String(day.closedOther)))
    const blkTd = el("td")
    if (day.blocked > 0) blkTd.appendChild(makeMetaChip(String(day.blocked), "bad"))
    else blkTd.appendChild(el("span", "lc-mono", "0"))
    tr.appendChild(blkTd)
    tr.appendChild(el("td", "lc-mono", String(day.unblocked)))
    tr.appendChild(el("td", "lc-mono", String(day.transitions)))
    tbody.appendChild(tr)
  }
  table.appendChild(tbody)
  scroll.appendChild(table)
  panel.appendChild(scroll)
  return panel
}

function renderRecentFeedPanel(
  data: TaskAnalyticsResponse,
  query: string,
  nowMs: number,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
): HTMLElement {
  const panel = el("section", "lc-panel")
  panel.setAttribute("aria-label", "Recent status changes")

  const filteredRecent = data.recentTransitions.filter((tr) =>
    matchesSearchText(query, [tr.shortId, tr.taskId, tr.title, tr.project, tr.from, tr.to, tr.session]),
  )

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  left.appendChild(el("h2", "", "Recent status changes"))
  left.appendChild(el("span", "lc-count", String(filteredRecent.length)))
  head.appendChild(left)
  head.appendChild(el("span", "lc-small-print", "Click any event to inspect task history"))
  panel.appendChild(head)

  const body = el("div", "lc-panel-body")
  if (filteredRecent.length === 0) {
    body.appendChild(el("p", "lc-small-print", "No status changes match in this window."))
  } else {
    const list = el("div", "lc-row-list")
    for (const tr of filteredRecent) {
      const row = el("button", "lc-row")
      row.type = "button"

      const main = el("span", "lc-row-main")
      main.appendChild(el("span", "lc-row-name", tr.title))
      const metaParts = [
        tr.shortId,
        tr.project,
        formatRelativeTime(tr.at, nowMs),
        ...(tr.session ? [`session ${tr.session}`] : []),
        ...(tr.inferred ? ["inferred from closed task"] : []),
      ]
      const detail = el("span", "lc-row-detail", metaParts.join(" · "))
      detail.title = formatTimestamp(tr.at)
      main.appendChild(detail)
      row.appendChild(main)

      const pair = el("span", "transition-pair")
      pair.appendChild(makeStatusTag(tr.from))
      pair.appendChild(el("span", "lc-mono", "→"))
      pair.appendChild(makeStatusTag(tr.to))
      if (tr.inferred) pair.appendChild(makeMetaChip("legacy", "other"))
      row.appendChild(pair)

      row.addEventListener("click", () => onSelectTask(tr.taskId))
      const sessionHref = sessionStudioUrl(cockpits, tr.session)
      if (sessionHref) {
        const wrap = el("div", "analytics-event-row")
        wrap.appendChild(row)
        wrap.appendChild(makeCockpitLink(sessionHref, "Studio", `Open session ${tr.session} in Rizzstructions Studio`))
        list.appendChild(wrap)
      } else {
        list.appendChild(row)
      }
    }
    body.appendChild(list)
  }

  panel.appendChild(body)
  return panel
}

/** Render the Status Changes analysis view backed by `GET /api/analytics`. */
export function renderAnalyticsView(
  container: HTMLElement,
  data: TaskAnalyticsResponse | null,
  selectedWindow: AnalyticsWindow,
  query: string,
  cockpits: SiblingCockpits,
  loading: boolean,
  error: string | null,
  callbacks: {
    readonly onChangeWindow: (window: AnalyticsWindow) => void
    readonly onSelectTask: (taskId: string) => void
  },
): void {
  container.replaceChildren()

  const toolbar = el("div", "analytics-toolbar")
  const choices = el("div", "chip-row")
  choices.setAttribute("role", "group")
  choices.setAttribute("aria-label", "Analytics time range")
  for (const [value, label] of WINDOW_CHOICES) {
    const btn = el("button", "lc-choice-pill", label)
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(selectedWindow === value))
    btn.addEventListener("click", () => callbacks.onChangeWindow(value))
    choices.appendChild(btn)
  }
  toolbar.appendChild(choices)

  if (data) {
    const provenance =
      data.inferredTransitions > 0
        ? `${data.recordedTransitions} recorded in history · ${data.inferredTransitions} inferred from pre-history tasks`
        : `${data.recordedTransitions} transitions recorded in task history`
    toolbar.appendChild(el("span", "lc-small-print", provenance))
  }
  container.appendChild(toolbar)

  if (error) {
    const box = el("section", "lc-explain-box bad")
    box.appendChild(el("strong", "lc-explain-label", "Could not load status-change analysis"))
    box.appendChild(el("p", "", error))
    container.appendChild(box)
    return
  }

  if (loading || !data) {
    container.appendChild(makeLoadingState("Computing status-change analysis from task history…"))
    return
  }

  const nowMs = Date.now()
  const kpis = el("div", "analytics-kpis")
  kpis.appendChild(
    makeMetricCell(
      "Status changes",
      String(data.totalTransitions),
      `Across ${data.tasksAnalyzed} tasks in scope`,
      "open",
    ),
  )
  kpis.appendChild(
    makeMetricCell(
      "Median cycle time",
      formatDurationHours(data.cycleTime.medianHours),
      data.cycleTime.sampleCount > 0
        ? `p90 ${formatDurationHours(data.cycleTime.p90Hours)} · avg ${formatDurationHours(data.cycleTime.avgHours)} (${data.cycleTime.sampleCount} resolved)`
        : "No resolved tasks in window",
      "good",
    ),
  )
  kpis.appendChild(
    makeMetricCell(
      "Blocks & recovery",
      `${data.blockStats.totalBlockTransitions} / ${data.blockStats.unblockedCount}`,
      `${data.blockStats.currentlyBlocked} blocked now · ${data.blockStats.tasksEverBlocked} ever blocked`,
      data.blockStats.currentlyBlocked > 0 ? "bad" : undefined,
    ),
  )
  kpis.appendChild(
    makeMetricCell(
      "Releases & reopens",
      `${data.blockStats.releasedToOpenCount} / ${data.blockStats.reopenedFromClosedCount}`,
      "Ongoing→open handoffs / reopened",
      data.blockStats.releasedToOpenCount > 0 ? "warn" : undefined,
    ),
  )
  container.appendChild(kpis)

  container.appendChild(makeOverviewSectionHead({ title: "Status flows & churn" }))
  const grid = el("div", "analytics-grid")
  grid.appendChild(renderFlowsPanel(data))
  grid.appendChild(renderChurnPanel(data, query, callbacks.onSelectTask))
  container.appendChild(grid)

  container.appendChild(makeOverviewSectionHead({ title: "Daily velocity & recent transitions" }))
  container.appendChild(renderDailyTablePanel(data))
  container.appendChild(renderRecentFeedPanel(data, query, nowMs, cockpits, callbacks.onSelectTask))
}
