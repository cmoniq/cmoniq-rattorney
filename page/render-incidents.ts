import { makeRequirementBadge } from "./cockpit-urls.js"
import { el, formatRelativeTime, formatTimestamp, makeMetaChip } from "./element.js"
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

function toneForIncident(inc: IncidentOverviewItem): string {
  if (inc.status === "resolved") return "good"
  if (inc.severity === "critical" || inc.severity === "high") return "bad"
  if (inc.status === "investigating" || inc.severity === "medium") return "warn"
  return "open"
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

/** Render the read-only Incidents view with severity/status filtering and remediation task links. */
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
    card.appendChild(el("p", "lc-small-print", "Loading read-only incidents…"))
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
  kpis.appendChild(makeCell("Resolved", countByMode.resolved, `${scoped.length} total matching scope`, "good"))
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
  toolbar.appendChild(el("span", "lc-small-print", "Read-only incident ledger — remediation tasks open in the task drawer."))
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
  const stack = el("div", "record-card-stack")
  for (const inc of visible.slice(0, 60)) {
    const card = el("article", "lc-card is-compact")
    card.dataset.tone = toneForIncident(inc)
    const head = el("div", "lc-card-head")
    const left = el("div", "chip-row")
    const sevBadge = el("span", "lc-kind-badge", inc.severity)
    sevBadge.dataset.kind = inc.severity === "critical" || inc.severity === "high" ? "vis" : inc.severity === "medium" ? "srq" : "doc"
    left.appendChild(sevBadge)
    left.appendChild(el("h3", "", inc.title))
    left.appendChild(makeMetaChip(inc.status, toneForIncident(inc)))
    const proj = el("span", "lc-kind-badge is-quiet", inc.project)
    proj.dataset.kind = "system"
    left.appendChild(proj)
    head.appendChild(left)
    const timeEl = el("span", "lc-small-print", formatRelativeTime(inc.resolvedAt ?? inc.updatedAt, nowMs))
    timeEl.title = `Created ${formatTimestamp(inc.createdAt)} · Updated ${formatTimestamp(inc.updatedAt)}`
    head.appendChild(timeEl)
    card.appendChild(head)

    if (inc.evidence) card.appendChild(el("p", "record-prose", `Evidence: ${inc.evidence}`))
    if (inc.rootCause) card.appendChild(el("p", "record-prose", `Root cause: ${inc.rootCause}`))

    const meta = el("div", "chip-row")
    meta.appendChild(el("span", "lc-mono lc-small-print", inc.id))
    for (const task of inc.remediationTasks) {
      const btn = el("button", "lc-button lc-button-small", `Task ${task.shortId}`)
      btn.type = "button"
      btn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      meta.appendChild(btn)
    }
    for (const ref of inc.requirements ?? []) {
      for (const id of ref.srqs ?? []) meta.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    }
    card.appendChild(meta)
    stack.appendChild(card)
  }
  container.appendChild(stack)
  if (visible.length > 60) {
    container.appendChild(el("p", "lc-small-print", `Showing top 60 of ${visible.length} matching incidents. Narrow with Search or Project filter.`))
  }
}
