import { makeRequirementBadge } from "./cockpit-urls.js"
import {
  el,
  formatRelativeTime,
  formatTimestamp,
  makeMetaChip,
  makeReviewPill,
  makeTelemetryTag,
  truncateText,
} from "./element.js"
import type { RequirementRefs, SiblingCockpits, TaskFacetCount } from "./types.js"

export type IncidentSeverity = "low" | "medium" | "high" | "critical"
export type IncidentStatus = "open" | "investigating" | "mitigated" | "resolved"
export type IncidentFilterMode = "active" | IncidentStatus | "all"

export interface IncidentOverviewItem {
  readonly id: string
  readonly title: string
  readonly severity: IncidentSeverity
  readonly status: IncidentStatus
  readonly project: string
  readonly evidence?: string
  readonly rootCause?: string
  readonly remediationTasks: readonly { readonly id: string; readonly shortId: string }[]
  readonly commits: readonly string[]
  readonly requestIds: readonly string[]
  readonly requirements?: readonly RequirementRefs[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly resolvedAt?: string
}

export interface IncidentOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly counts: {
    readonly total: number
    readonly active: number
    readonly open: number
    readonly investigating: number
    readonly mitigated: number
    readonly resolved: number
    readonly highOrCriticalActive: number
  }
  readonly projects: readonly TaskFacetCount[]
  readonly incidents: readonly IncidentOverviewItem[]
}

const FILTER_CHOICES: readonly (readonly [IncidentFilterMode, string])[] = [
  ["active", "Active"],
  ["open", "Open"],
  ["investigating", "Investigating"],
  ["mitigated", "Mitigated"],
  ["resolved", "Resolved"],
  ["all", "All"],
]

function kindForIncident(inc: IncidentOverviewItem): string {
  if (inc.status === "resolved") return "impl"
  if (inc.severity === "critical" || inc.severity === "high") return "vis"
  if (inc.status === "investigating" || inc.severity === "medium") return "srq"
  return "uc"
}

function telemetryClassForIncident(status: IncidentStatus): string {
  switch (status) {
    case "resolved":
      return "st-aligned"
    case "investigating":
      return "st-stale"
    case "mitigated":
      return "st-unimplemented"
    case "open":
      return "st-drifted"
  }
}

function severityPillTone(severity: IncidentSeverity, resolved: boolean): "good" | "bad" | "quiet" | undefined {
  if (resolved) return "quiet"
  if (severity === "critical" || severity === "high") return "bad"
  if (severity === "low") return "quiet"
  return undefined
}

function makeCell(label: string, value: number, detail: string, tone?: string): HTMLElement {
  const cell = el("div", "lc-cell")
  if (tone) cell.dataset.tone = tone
  cell.appendChild(el("span", "lc-group-label", label))
  cell.appendChild(el("strong", "lc-cell-value", String(value)))
  cell.appendChild(el("span", "lc-small-print", detail))
  return cell
}

function matchesScope(inc: IncidentOverviewItem, project: string, query: string): boolean {
  if (project && inc.project !== project) return false
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [inc.id, inc.title, inc.project, inc.severity, inc.status, inc.evidence ?? "", inc.rootCause ?? ""]
    .join(" ")
    .toLowerCase()
    .includes(needle)
}

function renderIncidentTicket(
  inc: IncidentOverviewItem,
  nowMs: number,
  cockpits: SiblingCockpits,
  callbacks: {
    readonly onSelectIncident: (inc: IncidentOverviewItem) => void
    readonly onSelectTask: (taskId: string) => void
  },
): HTMLElement {
  const isResolved = inc.status === "resolved"
  const isAttention = !isResolved && (inc.severity === "critical" || inc.severity === "high")
  const isActive = inc.status === "investigating"

  const classes = [
    "lc-card-ticket",
    "ticket-item",
    isAttention ? "is-attention" : "",
    isActive ? "is-active" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const ticket = el("article", classes)
  ticket.dataset.kind = kindForIncident(inc)
  ticket.dataset.incidentId = inc.id
  ticket.tabIndex = 0
  ticket.setAttribute("role", "button")
  ticket.setAttribute("aria-label", `${inc.title} (${inc.severity} ${inc.status})`)

  ticket.appendChild(el("div", "lc-card-stripe"))

  const body = el("div", "lc-card-body")
  const meta = el("div", "lc-card-meta")
  meta.appendChild(el("span", "", inc.id))

  const projBadge = el("span", "lc-kind-badge is-quiet", inc.project)
  projBadge.dataset.kind = "system"
  meta.appendChild(projBadge)

  const stampIso = inc.resolvedAt ?? inc.updatedAt
  const stampLabel = inc.resolvedAt ? "Resolved" : "Updated"
  const stamp = el("time", "ticket-time", `${stampLabel} ${formatRelativeTime(stampIso, nowMs)}`)
  stamp.dateTime = stampIso
  stamp.title = `${stampLabel} ${formatTimestamp(stampIso)} · Created ${formatTimestamp(inc.createdAt)}`
  meta.appendChild(stamp)
  body.appendChild(meta)

  body.appendChild(el("div", "lc-card-prose ticket-title", inc.title))

  const chips = el("div", "chip-row")
  for (const task of inc.remediationTasks) {
    const btn = el("button", "lc-button lc-button-small", `Task ${task.shortId}`)
    btn.type = "button"
    btn.addEventListener("click", (event) => {
      event.stopPropagation()
      callbacks.onSelectTask(task.id)
    })
    chips.appendChild(btn)
  }
  if (inc.commits.length > 0) {
    chips.appendChild(makeMetaChip(String(inc.commits.length), undefined, "Commits"))
  }
  if (inc.requestIds.length > 0) {
    chips.appendChild(makeMetaChip(String(inc.requestIds.length), undefined, "Requests"))
  }
  for (const ref of inc.requirements ?? []) {
    for (const id of ref.srqs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
  }
  if (chips.childElementCount > 0) body.appendChild(chips)

  const summaryNote = inc.rootCause
    ? `Root cause: ${truncateText(inc.rootCause, 130)}`
    : inc.evidence
      ? `Evidence: ${truncateText(inc.evidence, 130)}`
      : undefined
  if (summaryNote) {
    body.appendChild(el("p", "lc-small-print ticket-note", summaryNote))
  }
  ticket.appendChild(body)

  const stub = el("div", "lc-card-stub")
  const topNotch = el("span", "lc-stub-notch top")
  topNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(topNotch)

  const openBtn = el("button", "lc-button lc-button-small ticket-open-btn", "Details")
  openBtn.type = "button"
  openBtn.setAttribute("aria-label", `Open details for incident ${inc.title}`)
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    callbacks.onSelectIncident(inc)
  })
  stub.appendChild(openBtn)

  stub.appendChild(makeTelemetryTag(inc.status, telemetryClassForIncident(inc.status)))
  stub.appendChild(makeReviewPill("Sev", inc.severity, severityPillTone(inc.severity, isResolved)))
  stub.appendChild(
    makeReviewPill(
      "Fix",
      inc.remediationTasks.length > 0 ? `${inc.remediationTasks.length} task${inc.remediationTasks.length === 1 ? "" : "s"}` : "None",
      inc.remediationTasks.length > 0 ? "good" : isResolved ? "quiet" : "bad",
    ),
  )

  const botNotch = el("span", "lc-stub-notch bot")
  botNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(botNotch)
  ticket.appendChild(stub)

  ticket.addEventListener("click", () => callbacks.onSelectIncident(inc))
  ticket.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      callbacks.onSelectIncident(inc)
    }
  })

  return ticket
}

/** Render the read-only Incidents view using the canonical cardstock ticket look. */
export function renderIncidentsView(
  container: HTMLElement,
  data: IncidentOverviewResponse | null,
  filterMode: IncidentFilterMode,
  project: string,
  query: string,
  cockpits: SiblingCockpits,
  loading: boolean,
  error: string | null,
  callbacks: {
    readonly onFilterChange: (mode: IncidentFilterMode) => void
    readonly onSelectIncident: (inc: IncidentOverviewItem) => void
    readonly onSelectTask: (taskId: string) => void
    readonly onRetry: () => void
  },
): void {
  container.replaceChildren()
  if (error) {
    const box = el("section", "lc-explain-box")
    box.dataset.tone = "bad"
    box.appendChild(el("strong", "lc-explain-label", "Could not load incidents"))
    box.appendChild(el("p", "", error))
    const retry = el("button", "lc-button lc-button-small", "Retry")
    retry.type = "button"
    retry.addEventListener("click", callbacks.onRetry)
    box.appendChild(retry)
    container.appendChild(box)
    return
  }
  if (!data || loading) {
    const card = el("section", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print", "Loading incidents…"))
    container.appendChild(card)
    return
  }

  const scoped = data.incidents.filter((inc) => matchesScope(inc, project, query))
  const countByMode: Record<IncidentFilterMode, number> = {
    active: scoped.filter((i) => i.status !== "resolved").length,
    open: scoped.filter((i) => i.status === "open").length,
    investigating: scoped.filter((i) => i.status === "investigating").length,
    mitigated: scoped.filter((i) => i.status === "mitigated").length,
    resolved: scoped.filter((i) => i.status === "resolved").length,
    all: scoped.length,
  }
  const highCrit = scoped.filter((i) => i.status !== "resolved" && (i.severity === "critical" || i.severity === "high")).length

  const kpis = el("div", "analytics-kpis")
  kpis.appendChild(makeCell("Active incidents", countByMode.active, "Open, investigating, or mitigated", countByMode.active > 0 ? "warn" : "good"))
  kpis.appendChild(makeCell("Critical / High", highCrit, "Active high-severity incidents", highCrit > 0 ? "bad" : undefined))
  kpis.appendChild(makeCell("Investigating", countByMode.investigating, `${countByMode.mitigated} mitigated`, countByMode.investigating > 0 ? "open" : undefined))
  kpis.appendChild(makeCell("Resolved", countByMode.resolved, `${scoped.length} matching scope`, "good"))
  container.appendChild(kpis)

  const toolbar = el("div", "analytics-toolbar")
  const pills = el("div", "chip-row")
  for (const [mode, label] of FILTER_CHOICES) {
    const btn = el("button", "lc-choice-pill")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(filterMode === mode))
    btn.appendChild(document.createTextNode(`${label} `))
    btn.appendChild(el("span", "lc-mono", String(countByMode[mode])))
    btn.addEventListener("click", () => callbacks.onFilterChange(mode))
    pills.appendChild(btn)
  }
  toolbar.appendChild(pills)
  toolbar.appendChild(el("span", "lc-small-print", "Select any incident ticket to inspect evidence, root cause, and remediation tasks."))
  container.appendChild(toolbar)

  const visible = scoped.filter((i) => (filterMode === "all" ? true : filterMode === "active" ? i.status !== "resolved" : i.status === filterMode))
  if (visible.length === 0) {
    const empty = el("section", "lc-card lc-empty-state")
    empty.appendChild(el("h2", "", "No incidents match this filter"))
    empty.appendChild(el("p", "lc-small-print", "Switch to All or clear search/project filters to inspect historical incidents."))
    container.appendChild(empty)
    return
  }

  const nowMs = Date.now()
  const panel = el("section", "lc-panel")
  const head = el("div", "lc-panel-head")
  const titleRow = el("div", "chip-row")
  titleRow.appendChild(el("h2", "", "Incidents"))
  titleRow.appendChild(el("span", "lc-count", String(visible.length)))
  head.appendChild(titleRow)
  head.appendChild(el("span", "lc-small-print", filterMode === "active" ? "Active incidents" : `Status: ${filterMode}`))
  panel.appendChild(head)

  const panelBody = el("div", "lc-panel-body")
  const grid = el("div", "ticket-grid")
  for (const inc of visible.slice(0, 60)) {
    grid.appendChild(
      renderIncidentTicket(inc, nowMs, cockpits, {
        onSelectIncident: callbacks.onSelectIncident,
        onSelectTask: callbacks.onSelectTask,
      }),
    )
  }
  panelBody.appendChild(grid)
  if (visible.length > 60) {
    panelBody.appendChild(el("p", "lc-small-print", `Showing top 60 of ${visible.length} matching incidents. Narrow with Search or Project filter.`))
  }
  panel.appendChild(panelBody)
  container.appendChild(panel)
}
