import { makeRequirementBadge } from "./cockpit-urls.js"
import { el, formatRelativeTime, formatTimestamp, makeMetaChip, truncateText } from "./element.js"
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

function statusDotTone(inc: IncidentOverviewItem): string {
  if (inc.status === "resolved") return "good"
  if (inc.severity === "critical" || inc.severity === "high" || inc.status === "open") return "bad"
  if (inc.status === "investigating") return "warn"
  return "open"
}

/**
 * Render one operational incident as the same crisp perforated cardstock ticket (`lc-rat-ticket`)
 * used on Overview — wide 152px stub eliminates narrow-stub mid-word wrapping while preserving
 * remediation links and advisory `triageSignals` (`SRQ-RAT-219`).
 */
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
  const isUrgent = !isResolved && (inc.severity === "critical" || inc.severity === "high")
  const dotTone = statusDotTone(inc)

  const ticket = el("article", `lc-rat-ticket${isUrgent ? " is-incident" : isResolved ? " is-ready" : ""}`)
  ticket.dataset.incidentId = inc.id
  ticket.tabIndex = 0
  ticket.setAttribute("role", "button")
  ticket.setAttribute("aria-label", `${inc.title} (${inc.severity} ${inc.status})`)

  const body = el("div", "lc-rat-ticket-body")
  const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", inc.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    callbacks.onSelectIncident(inc)
  })
  body.appendChild(titleBtn)

  const meta = el("div", "lc-rat-ticket-meta")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = dotTone
  meta.appendChild(dot)
  const stampIso = inc.resolvedAt ?? inc.updatedAt
  const stampLabel = inc.resolvedAt ? "Resolved" : "Updated"
  const timeText = `${stampLabel} ${formatRelativeTime(stampIso, nowMs)}`
  const metaSpan = el("span", "", [inc.status, inc.project, timeText].filter(Boolean).join(" · "))
  metaSpan.title = `${stampLabel} ${formatTimestamp(stampIso)} · Created ${formatTimestamp(inc.createdAt)}`
  meta.appendChild(metaSpan)
  body.appendChild(meta)

  const summaryNote = inc.rootCause
    ? `Root cause: ${truncateText(inc.rootCause, 130)}`
    : inc.evidence
      ? `Evidence: ${truncateText(inc.evidence, 130)}`
      : undefined
  if (summaryNote) {
    body.appendChild(el("p", "lc-small-print ticket-note", summaryNote))
  }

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
  for (const ref of (inc.requirements ?? []).slice(0, 1)) {
    for (const id of (ref.srqs ?? []).slice(0, 2)) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
  }
  for (const tag of inc.tags.slice(0, 2)) {
    chips.appendChild(makeMetaChip(tag))
  }
  if (inc.tags.length > 2) {
    chips.appendChild(makeMetaChip(`+${inc.tags.length - 2}`, "other"))
  }
  if (chips.childElementCount > 0) body.appendChild(chips)
  ticket.appendChild(body)

  const stub = el("div", "lc-rat-ticket-stub")
  const serial = el("div", "lc-rat-ticket-serial")
  serial.appendChild(el("span", "", `${inc.severity} · ${inc.remediationTasks.length > 0 ? `${inc.remediationTasks.length} fix` : "no fix"}`))
  const stubDot = el("span", "lc-dot")
  stubDot.setAttribute("aria-hidden", "true")
  stubDot.dataset.tone = dotTone
  serial.appendChild(stubDot)
  stub.appendChild(serial)

  const openBtn = el("button", "lc-button lc-button-small", "Inspect")
  openBtn.type = "button"
  openBtn.setAttribute("aria-label", `Inspect incident ${inc.title}`)
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    callbacks.onSelectIncident(inc)
  })
  stub.appendChild(openBtn)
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
