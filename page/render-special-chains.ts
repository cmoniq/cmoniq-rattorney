import type { ChainGroup } from "./chain-graph.js"
import {
  el,
  formatPercent,
  formatRelativeTime,
  formatWindowRange,
  makeEffectiveStatusTag,
  makeMetaChip,
  makeStatusTag,
} from "./element.js"
import { effectiveStatusOf, type FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskTicket } from "./render-ticket.js"
import type { SpecialChainSpec } from "./special-chains.js"
import type { TaskOverviewItem } from "./types.js"

const HISTORY_ROW_LIMIT = 25
const AUDIT_TICKET_PREVIEW_LIMIT = 24

export interface SpecialChainCallbacks {
  readonly onSelectTask: (taskId: string) => void
  readonly onFilterChainInTickets: (chainName: string) => void
  readonly launcher?: TaskLaunchController
}

function makeProgressBar(pct: number, tone: string): HTMLElement {
  const bar = el("div", "lc-progress")
  bar.dataset.tone = tone
  const fill = el("span")
  fill.style.width = `${pct}%`
  bar.appendChild(fill)
  return bar
}

function makeCell(label: string, value: string | number, detail: string, tone?: string): HTMLElement {
  const cell = el("div", "lc-cell")
  if (tone) cell.dataset.tone = tone
  cell.appendChild(el("span", "lc-group-label", label))
  cell.appendChild(el("strong", "lc-cell-value", String(value)))
  cell.appendChild(el("span", "lc-small-print", detail))
  return cell
}

function makeCompactTaskRow(
  item: TaskOverviewItem,
  nowMs: number,
  onSelectTask: (taskId: string) => void,
  extraDetail?: string,
): HTMLLIElement {
  const li = el("li")
  const btn = el("button", "lc-row")
  btn.type = "button"
  const main = el("span", "lc-row-main")
  main.appendChild(el("span", "lc-row-name", item.title))
  const stamp = item.closedAt ?? item.updatedAt
  const parts = [item.shortId, item.project, formatRelativeTime(stamp, nowMs)]
  if (extraDetail) parts.push(extraDetail)
  main.appendChild(el("span", "lc-row-detail", parts.join(" · ")))
  btn.appendChild(main)
  const effective = effectiveStatusOf(item)
  btn.appendChild(effective === "closed" ? makeStatusTag(item.status) : makeEffectiveStatusTag(effective))
  btn.addEventListener("click", () => onSelectTask(item.id))
  li.appendChild(btn)
  return li
}

function makeHistoryFold(
  summaryText: string,
  items: readonly TaskOverviewItem[],
  nowMs: number,
  onSelectTask: (taskId: string) => void,
): HTMLDetailsElement {
  const fold = el("details", "lc-fold-card")
  fold.appendChild(el("summary", "", summaryText))
  const body = el("div", "lc-fold-card-body special-fold-list")
  const sorted = [...items].sort((a, b) => (b.closedAt ?? b.updatedAt).localeCompare(a.closedAt ?? a.updatedAt))
  const ul = el("ul", "lc-row-list")
  for (const item of sorted.slice(0, HISTORY_ROW_LIMIT)) {
    ul.appendChild(makeCompactTaskRow(item, nowMs, onSelectTask, item.resolution))
  }
  body.appendChild(ul)
  if (sorted.length > HISTORY_ROW_LIMIT) {
    body.appendChild(
      el("p", "lc-small-print", `Showing latest ${HISTORY_ROW_LIMIT} of ${sorted.length} historical items. Use "Filter in Tickets" or Closed view to inspect all.`),
    )
  }
  fold.appendChild(body)
  return fold
}

function renderBatchDeliveryBody(
  body: HTMLElement,
  group: ChainGroup,
  state: FilterState,
  nowMs: number,
  callbacks: SpecialChainCallbacks,
): void {
  const active = group.tasks.filter((t) => effectiveStatusOf(t) !== "closed")
  const closed = group.tasks.filter((t) => effectiveStatusOf(t) === "closed")

  const runningOrReady = active.filter((t) => {
    const eff = effectiveStatusOf(t)
    return eff === "ongoing" || eff === "open"
  })
  const scheduledWaiting = active.filter((t) => effectiveStatusOf(t) === "waiting")
  const blocked = active.filter((t) => effectiveStatusOf(t) === "blocked")
  const awaitingPromo = active.filter((t) => effectiveStatusOf(t) === "backlog")
  const activeRoom = active.reduce((sum, t) => sum + (t.batch?.roomEstimate ?? 0), 0)

  const kpis = el("div", "special-chain-kpis")
  kpis.appendChild(makeCell("Running / Ready", runningOrReady.length, "Active or runnable in current window", runningOrReady.length > 0 ? "good" : undefined))
  kpis.appendChild(makeCell("Scheduled / Waiting", scheduledWaiting.length, "Waiting for next 5h quotapus window or predecessors", scheduledWaiting.length > 0 ? "open" : undefined))
  kpis.appendChild(makeCell("Awaiting promotion", awaitingPromo.length, "Backlog until promoted to open", awaitingPromo.length > 0 ? "accent" : undefined))
  kpis.appendChild(makeCell("Active room est.", activeRoom > 0 ? formatPercent(activeRoom) : "—", `${blocked.length} blocked · ${closed.length} closed`, blocked.length > 0 ? "bad" : undefined))
  body.appendChild(kpis)

  const lanes: ReadonlyArray<readonly [string, string, readonly TaskOverviewItem[], string | undefined]> = [
    ["Running & Ready now", "Active claims or runnable in the current 5h window", runningOrReady, "good"],
    ["Scheduled / Waiting", "Queued for upcoming quotapus room or predecessors", scheduledWaiting, "open"],
    ["Blocked in delivery", "Needs intervention before resuming", blocked, "bad"],
    ["Backlog — awaiting promotion", "Promote to open for taskybara to pick up", awaitingPromo, "accent"],
  ]

  const laneStack = el("div", "special-chain-lanes")
  for (const [title, note, items, tone] of lanes) {
    if (items.length === 0) continue
    const lane = el("div", "special-lane")
    const head = el("div", "special-lane-head")
    const left = el("div", "chip-row")
    if (tone) {
      const dot = el("span", "lc-dot")
      dot.dataset.tone = tone
      left.appendChild(dot)
    }
    left.appendChild(el("span", "lc-group-label", title))
    const cnt = el("span", "lc-count", String(items.length))
    if (tone) cnt.dataset.tone = tone
    left.appendChild(cnt)
    head.appendChild(left)
    head.appendChild(el("span", "lc-small-print", note))
    lane.appendChild(head)

    const grid = el("div", "ticket-grid")
    for (const item of items) {
      const firstWin = item.batch?.roomPlan?.windows?.[0]
      grid.appendChild(
        renderTaskTicket(item, {
          selectedTaskId: state.selectedTaskId,
          nowMs,
          extraChip: firstWin
            ? { label: item.batch?.readyNow ? "Window" : "Next", text: formatWindowRange(firstWin.start, firstWin.end), tone: item.batch?.readyNow ? "good" : "open" }
            : undefined,
          onSelectTask: callbacks.onSelectTask,
          launcher: callbacks.launcher,
        }),
      )
    }
    lane.appendChild(grid)
    laneStack.appendChild(lane)
  }
  if (laneStack.childElementCount > 0) body.appendChild(laneStack)
  else body.appendChild(el("p", "lc-small-print", "No active batch-delivery items right now."))

  if (closed.length > 0) {
    const resolved = closed.filter((t) => t.status === "resolved").length
    const superseded = closed.filter((t) => t.status === "superseded").length
    const other = closed.length - resolved - superseded
    const summary = `Batch history (${closed.length}: ${resolved} resolved · ${superseded} superseded${other > 0 ? ` · ${other} dropped/declined` : ""})`
    body.appendChild(makeHistoryFold(summary, closed, nowMs, callbacks.onSelectTask))
  }
}

function renderMaintenanceBody(
  body: HTMLElement,
  group: ChainGroup,
  state: FilterState,
  nowMs: number,
  callbacks: SpecialChainCallbacks,
): void {
  const active = group.tasks.filter((t) => effectiveStatusOf(t) !== "closed")
  const byProject = new Map<string, TaskOverviewItem[]>()
  for (const t of group.tasks) {
    const list = byProject.get(t.project) ?? []
    list.push(t)
    byProject.set(t.project, list)
  }

  let latestResolvedIso: string | undefined
  for (const t of group.tasks) {
    if (t.status !== "resolved") continue
    const stamp = t.closedAt ?? t.updatedAt
    if (!latestResolvedIso || stamp > latestResolvedIso) latestResolvedIso = stamp
  }

  const kpis = el("div", "special-chain-kpis")
  kpis.appendChild(makeCell("Active passes", active.length, "At most 1 open per project", active.length > 0 ? "warn" : undefined))
  kpis.appendChild(makeCell("Projects swept", byProject.size, "Distinct repositories tracked", "good"))
  kpis.appendChild(makeCell("Resolved sweeps", group.resolvedCount, `${group.tasks.length} total maintenance passes`, "good"))
  kpis.appendChild(makeCell("Latest sweep", latestResolvedIso ? formatRelativeTime(latestResolvedIso, nowMs) : "—", "Most recent resolved pass", "open"))
  body.appendChild(kpis)

  if (active.length > 0) {
    const grid = el("div", "ticket-grid")
    for (const item of active) {
      grid.appendChild(renderTaskTicket(item, {
        selectedTaskId: state.selectedTaskId,
        nowMs,
        onSelectTask: callbacks.onSelectTask,
        launcher: callbacks.launcher,
      }))
    }
    body.appendChild(grid)
  }

  const latestPerProject = [...byProject.entries()]
    .map(([project, list]) => {
      const sorted = [...list].sort((a, b) => (b.closedAt ?? b.updatedAt).localeCompare(a.closedAt ?? a.updatedAt))
      return { project, count: list.length, latest: sorted[0]! }
    })
    .sort((a, b) => (b.latest.closedAt ?? b.latest.updatedAt).localeCompare(a.latest.closedAt ?? a.latest.updatedAt))

  const fold = el("details", "lc-fold-card")
  if (active.length === 0) fold.open = true
  fold.appendChild(el("summary", "", `Per-project maintenance ledger (${latestPerProject.length} projects)`))
  const foldBody = el("div", "lc-fold-card-body special-fold-list")
  const ul = el("ul", "lc-row-list")
  for (const entry of latestPerProject) {
    const li = el("li")
    const btn = el("button", "lc-row")
    btn.type = "button"
    const main = el("span", "lc-row-main")
    main.appendChild(el("span", "lc-row-name", entry.project))
    const stamp = entry.latest.closedAt ?? entry.latest.updatedAt
    const sweeps = `${entry.count} total sweep${entry.count === 1 ? "" : "s"}`
    main.appendChild(el("span", "lc-row-detail", `${entry.latest.shortId} · last pass ${formatRelativeTime(stamp, nowMs)} · ${sweeps}`))
    btn.appendChild(main)
    const latestEff = effectiveStatusOf(entry.latest)
    btn.appendChild(
      latestEff === "closed" ? makeStatusTag(entry.latest.status) : makeEffectiveStatusTag(latestEff),
    )
    btn.addEventListener("click", () => callbacks.onSelectTask(entry.latest.id))
    li.appendChild(btn)
    ul.appendChild(li)
  }
  foldBody.appendChild(ul)
  fold.appendChild(foldBody)
  body.appendChild(fold)
}

function renderDeferredBody(
  body: HTMLElement,
  group: ChainGroup,
  nowMs: number,
  callbacks: SpecialChainCallbacks,
): void {
  const parked = group.tasks.filter((t) => effectiveStatusOf(t) !== "closed")
  const closed = group.tasks.filter((t) => effectiveStatusOf(t) === "closed")

  const kpis = el("div", "special-chain-kpis")
  kpis.appendChild(makeCell("Parked concerns", parked.length, "Held intentionally out of active queue", "other"))
  kpis.appendChild(makeCell("Projects", new Set(parked.map((t) => t.project)).size, "With parked items"))
  kpis.appendChild(makeCell("Closed / Dropped", closed.length, "Resolved or retired deferred items"))
  body.appendChild(kpis)

  if (parked.length > 0) {
    const ul = el("ul", "lc-row-list")
    const sorted = [...parked].sort((a, b) => a.project.localeCompare(b.project) || b.updatedAt.localeCompare(a.updatedAt))
    for (const item of sorted) {
      ul.appendChild(makeCompactTaskRow(item, nowMs, callbacks.onSelectTask, "parked"))
    }
    body.appendChild(ul)
  } else {
    body.appendChild(el("p", "lc-small-print", "No active parked concerns under current scope filters."))
  }

  if (closed.length > 0) {
    body.appendChild(makeHistoryFold(`Closed / dropped deferred items (${closed.length})`, closed, nowMs, callbacks.onSelectTask))
  }
}

function renderAuditPlansBody(
  body: HTMLElement,
  group: ChainGroup,
  state: FilterState,
  nowMs: number,
  callbacks: SpecialChainCallbacks,
): void {
  const active = group.tasks.filter((t) => effectiveStatusOf(t) !== "closed")
  const ready = active.filter((t) => effectiveStatusOf(t) === "open")
  const blocked = active.filter((t) => effectiveStatusOf(t) === "blocked")
  const pct = group.tasks.length > 0 ? Math.round((group.terminalCount / group.tasks.length) * 100) : 0

  const progressRow = el("div", "chain-progress-row")
  progressRow.appendChild(makeProgressBar(pct, "draft"))
  progressRow.appendChild(el("span", "lc-small-print chain-progress-label", `${pct}% processed (${group.terminalCount}/${group.tasks.length})`))
  body.appendChild(progressRow)

  const kpis = el("div", "special-chain-kpis")
  kpis.appendChild(makeCell("Ready now", ready.length, "Runnable in current quota window", ready.length > 0 ? "good" : undefined))
  kpis.appendChild(makeCell("Open / Queued", active.length - blocked.length, "Waiting for audit execution", "draft"))
  kpis.appendChild(makeCell("Blocked", blocked.length, "Audit plans requiring attention", blocked.length > 0 ? "bad" : undefined))
  kpis.appendChild(makeCell("Processed", group.terminalCount, `${group.resolvedCount} resolved across ${group.projects.length} projects`, "good"))
  body.appendChild(kpis)

  // Compact per-project coverage breakdown (renders instantaneously even with 5,000+ audit plans)
  const perProject = new Map<string, { total: number; active: number; ready: number; blocked: number; resolved: number }>()
  for (const t of group.tasks) {
    const entry = perProject.get(t.project) ?? { total: 0, active: 0, ready: 0, blocked: 0, resolved: 0 }
    entry.total += 1
    const eff = effectiveStatusOf(t)
    if (eff === "closed") {
      if (t.status === "resolved") entry.resolved += 1
    } else {
      entry.active += 1
      if (eff === "open") entry.ready += 1
      if (eff === "blocked") entry.blocked += 1
    }
    perProject.set(t.project, entry)
  }

  const projectGrid = el("div", "audit-project-grid")
  const rankedProjects = [...perProject.entries()].sort((a, b) => b[1].active - a[1].active || b[1].total - a[1].total)
  for (const [project, stats] of rankedProjects.slice(0, 12)) {
    const cell = el("div", "lc-cell")
    if (stats.blocked > 0) cell.dataset.tone = "bad"
    else if (stats.ready > 0) cell.dataset.tone = "good"
    const head = el("div", "audit-project-head")
    head.appendChild(el("strong", "", project))
    head.appendChild(el("span", "lc-mono", `${stats.active} active`))
    cell.appendChild(head)
    const donePct = stats.total > 0 ? Math.round(((stats.total - stats.active) / stats.total) * 100) : 100
    cell.appendChild(makeProgressBar(donePct, stats.blocked > 0 ? "bad" : "draft"))
    cell.appendChild(el("span", "lc-small-print", `${stats.ready} ready · ${stats.blocked} blocked · ${stats.total} total`))
    projectGrid.appendChild(cell)
  }
  body.appendChild(projectGrid)
  if (rankedProjects.length > 12) {
    body.appendChild(el("p", "lc-small-print", `Showing top 12 of ${rankedProjects.length} projects by active audit plans.`))
  }

  if (active.length > 0) {
    const fold = el("details", "lc-fold-card")
    fold.appendChild(el("summary", "", `Active audit-plan tickets (showing ${Math.min(AUDIT_TICKET_PREVIEW_LIMIT, active.length)} of ${active.length})`))
    const foldBody = el("div", "lc-fold-card-body")
    const grid = el("div", "ticket-grid")
    const prioritized = [...active].sort((a, b) => Number(b.isReady) - Number(a.isReady) || b.updatedAt.localeCompare(a.updatedAt))
    for (const item of prioritized.slice(0, AUDIT_TICKET_PREVIEW_LIMIT)) {
      grid.appendChild(renderTaskTicket(item, { selectedTaskId: state.selectedTaskId, nowMs, onSelectTask: callbacks.onSelectTask }))
    }
    foldBody.appendChild(grid)
    fold.appendChild(foldBody)
    body.appendChild(fold)
  }
}

/** Render a purpose-built Ligne Claire cardstock section for one special system/convention chain. */
export function renderSpecialChainCard(
  group: ChainGroup,
  spec: SpecialChainSpec,
  state: FilterState,
  nowMs: number,
  callbacks: SpecialChainCallbacks,
): HTMLElement {
  const card = el("section", "lc-card special-chain-card")
  card.dataset.tone = spec.tone
  card.dataset.specialChain = spec.id
  card.setAttribute("aria-label", `${spec.title} (${spec.id})`)

  const head = el("div", "lc-card-head")
  const left = el("div", "chip-row")
  const badge = el("span", "lc-kind-badge", spec.badge)
  badge.dataset.kind = spec.kind
  left.appendChild(badge)
  left.appendChild(el("h2", "", spec.title))
  left.appendChild(makeMetaChip(spec.id, spec.tone))
  const count = el("span", "lc-count", `${group.activeCount} active / ${group.tasks.length}`)
  count.dataset.tone = spec.tone
  left.appendChild(count)
  head.appendChild(left)

  const right = el("div", "chip-row")
  const openTicketsBtn = el("button", "lc-text-button", "Filter in Tickets")
  openTicketsBtn.type = "button"
  openTicketsBtn.addEventListener("click", () => callbacks.onFilterChainInTickets(group.name))
  right.appendChild(openTicketsBtn)
  head.appendChild(right)
  card.appendChild(head)

  card.appendChild(el("p", "lc-small-print special-chain-desc", spec.summary))

  const body = el("div", "chain-body")
  if (spec.id === "batch-delivery") renderBatchDeliveryBody(body, group, state, nowMs, callbacks)
  else if (spec.id === "project-maintenance") renderMaintenanceBody(body, group, state, nowMs, callbacks)
  else if (spec.id === "deferred") renderDeferredBody(body, group, nowMs, callbacks)
  else renderAuditPlansBody(body, group, state, nowMs, callbacks)

  card.appendChild(body)
  return card
}
