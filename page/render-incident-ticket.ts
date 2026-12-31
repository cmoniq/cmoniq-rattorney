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
import { appendIncidentTriageSignalChips } from "./triage-badges.js"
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
  readonly tags: readonly string[]
  readonly evidence?: string
  readonly rootCause?: string
  readonly remediationTasks: readonly {
    readonly id: string
    readonly shortId: string
    readonly status?: string
    readonly effectiveStatus?: string
    readonly missing?: boolean
  }[]
  readonly triageSignals?: readonly string[]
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
  readonly tags: readonly TaskFacetCount[]
  readonly incidents: readonly IncidentOverviewItem[]
}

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

/** Render one operational incident using the canonical multi-ply cardstock ticket (`lc-card-ticket`). */
export function renderIncidentTicket(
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
  appendIncidentTriageSignalChips(chips, inc.triageSignals)
  for (const task of inc.remediationTasks) {
    const label = task.missing ? `Task ${task.shortId} (missing)` : task.status ? `Task ${task.shortId} · ${task.status}` : `Task ${task.shortId}`
    const btn = el("button", "lc-button lc-button-small", label)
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
  for (const tag of inc.tags.slice(0, 5)) {
    chips.appendChild(makeMetaChip(tag, undefined, "Tag"))
  }
  if (inc.tags.length > 5) {
    chips.appendChild(makeMetaChip(`+${inc.tags.length - 5}`, "other"))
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
