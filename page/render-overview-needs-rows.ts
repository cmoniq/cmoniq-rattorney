import { el, formatRelativeTime, makeTelemetryTag, truncateText } from "./element.js"
import { openHoldsOf } from "./render-decision-context.js"
import { formatConflictComparisonLine, type ParkedConflictSummary } from "./render-conflict-drawer.js"
import type { IncidentOverviewItem } from "./render-incidents.js"
import type { OverviewNeedsCallbacks } from "./render-overview-needs.js"
import type { LiveRequestItem } from "./render-requests.js"
import { makeStructureIcon } from "./structure-icons.js"
import { appendIncidentTriageSignalChips } from "./triage-badges.js"

export {
  isPassiveOngoingBlockedTask,
  liveKindLabel,
  renderBlockedTaskNeedRow,
  renderHumanTaskNeedCard,
  renderLiveSpeechNeedCard,
  renderPassiveWaitingFold,
} from "./render-overview-card-parts.js"

export interface RowRecordKind {
  readonly label: "Request" | "Session" | "Task" | "Incident" | "Conflict" | "Worker"
  readonly kind: "system" | "uc" | "vis" | "doc" | "epi"
}

/** Build an external Drafting Copper section header (`lc-section-head is-copper`) with optional count and right action. */
export function makeOverviewSectionHead(spec: {
  readonly title: string
  readonly count?: number
  readonly countTone?: string
  readonly action?: HTMLElement
}): HTMLDivElement {
  const row = el("div", "overview-section-head")
  const head = el("div", "lc-section-head is-copper", spec.title)
  if (spec.count !== undefined) {
    const badge = el("span", "lc-count", String(spec.count))
    if (spec.countTone) badge.dataset.tone = spec.countTone
    head.appendChild(badge)
  }
  row.appendChild(head)
  if (spec.action) row.appendChild(spec.action)
  return row
}

/** Build a collapsed compact inline row disclosure (`<details class="lc-disclosure is-compact">`) used in Live views. */
export function makeInlineRowDisclosure(
  summaryText: string,
  bodyNodes: readonly (HTMLElement | undefined)[],
): HTMLDetailsElement | undefined {
  const present = bodyNodes.filter((n): n is HTMLElement => Boolean(n))
  if (present.length === 0) return undefined
  const details = el("details", "lc-disclosure is-compact overview-row-disclosure")
  details.open = false
  details.appendChild(el("summary", "", summaryText))
  const body = el("div", "lc-disclosure-body")
  for (const node of present) body.appendChild(node)
  details.appendChild(body)
  return details
}

/** Build a calm Tier-1 row meta line used in Live workspace rows (`render-live-sessions.ts`, `render-live-spotlight.ts`). */
export function makeRowKicker(
  dotTone: string | undefined,
  kindLabel: string,
  metaParts: readonly (string | undefined)[],
  recordKind?: RowRecordKind,
): HTMLDivElement {
  const kicker = el("div", "overview-item-kicker")
  if (recordKind) {
    const badge = el("span", "lc-kind-badge is-quiet", recordKind.label)
    badge.dataset.kind = recordKind.kind
    kicker.appendChild(badge)
  }
  if (dotTone !== undefined) {
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    if (dotTone) dot.dataset.tone = dotTone
    kicker.appendChild(dot)
  }
  const parts = [kindLabel, ...metaParts.filter((p): p is string => Boolean(p))].filter((p) => p.length > 0)
  kicker.appendChild(el("span", "lc-row-detail", parts.join(" · ")))
  return kicker
}

export function phaseBadgeForLive(req: LiveRequestItem): HTMLSpanElement {
  switch (req.phase) {
    case "question":
      return makeTelemetryTag("Question", "st-drifted")
    case "blocked":
      return makeTelemetryTag("Blocked", "st-drifted")
    case "judgement-needed":
      return makeTelemetryTag("Judgement", "st-stale")
    case "unvalidated":
      return makeTelemetryTag("Unvalidated", "st-drifted")
    case "reading":
      return makeTelemetryTag("Reading", "st-unimplemented")
    case "validated":
      return makeTelemetryTag("Validated", "st-aligned")
    default:
      return makeTelemetryTag("Working", "st-stale")
  }
}

export function snippetForLiveAttention(req: LiveRequestItem): string {
  const openHolds = openHoldsOf(req)
  const parts: string[] = []
  if (openHolds.length > 0) {
    const extra = openHolds.length > 1 ? ` (+${openHolds.length - 1} more)` : ""
    parts.push(`Hold: ${truncateText(openHolds[0]!.operation, 120)}${extra}`)
  }
  if (req.awaitingQuestions.length > 0) {
    const extra = req.awaitingQuestions.length > 1 ? ` (+${req.awaitingQuestions.length - 1} more)` : ""
    parts.push(`Question: ${truncateText(req.awaitingQuestions[0]!, 140)}${extra}`)
  } else if (req.ambiguity) {
    parts.push(`Ambiguity (${req.ambiguity.verdict}): ${truncateText(req.ambiguity.text, 140)}`)
  } else if (req.validation?.evidence) {
    parts.push(truncateText(req.validation.evidence, 150))
  } else if (parts.length === 0 && req.requestedAction && req.requestedAction !== req.title) {
    parts.push(truncateText(req.requestedAction, 150))
  }
  return parts.join(" · ")
}

/** Render one active incident as a fault-bordered perforated ticket (`lc-rat-ticket is-incident`). */
export function renderIncidentNeedRow(
  inc: IncidentOverviewItem,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
  isPrimaryRow = false,
): HTMLElement {
  const card = el("article", "lc-rat-ticket is-incident")
  card.dataset.attentionKind = "incident"

  const body = el("div", "lc-rat-ticket-body")
  const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", inc.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectIncident(inc))
  body.appendChild(titleBtn)

  const meta = el("div", "lc-rat-ticket-meta")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = "bad"
  meta.appendChild(dot)
  const parts = [
    inc.rootCause ? `${inc.severity} · ${truncateText(inc.rootCause, 64)}` : inc.severity,
    inc.project,
    formatRelativeTime(inc.updatedAt, nowMs),
  ].filter((p): p is string => Boolean(p))
  meta.appendChild(el("span", "", parts.join(" · ")))
  appendIncidentTriageSignalChips(meta, inc.triageSignals, 2)
  body.appendChild(meta)
  card.appendChild(body)

  const stub = el("div", "lc-rat-ticket-stub")
  const serial = el("div", "lc-rat-ticket-serial")
  serial.appendChild(el("span", "", inc.severity))
  const stubDot = el("span", "lc-dot")
  stubDot.setAttribute("aria-hidden", "true")
  stubDot.dataset.tone = "bad"
  serial.appendChild(stubDot)
  stub.appendChild(serial)

  const openBtn = el("button", `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`, "Inspect")
  openBtn.type = "button"
  openBtn.addEventListener("click", () => callbacks.onSelectIncident(inc))
  stub.appendChild(openBtn)
  card.appendChild(stub)
  return card
}

/** Render one parked sync conflict as a split Board vs Local reconciliation slip (`lc-rat-conflict`, zero text tag). */
export function renderConflictNeedRow(
  conflict: ParkedConflictSummary,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
  isPrimaryRow = false,
): HTMLElement {
  const card = el("article", "lc-rat-conflict")
  card.dataset.attentionKind = "conflict"
  card.dataset.conflictId = conflict.conflictId

  const top = el("div", "lc-rat-conflict-top")
  const label = conflict.title ?? conflict.shortId ?? conflict.recordId
  if (callbacks.onInspectConflict) {
    const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", label)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onInspectConflict?.(conflict))
    top.appendChild(titleBtn)
  } else if (conflict.db === "tasks") {
    const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", label)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectTask(conflict.recordId))
    top.appendChild(titleBtn)
  } else {
    top.appendChild(el("div", "lc-rat-ticket-title overview-item-title", label))
  }

  const preferRemote = Boolean(conflict.diff?.remoteClosed && conflict.diff?.metadataOnlyLocal)
  const primaryCls = `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`
  if (preferRemote || !callbacks.onInspectConflict) {
    const keepRemoteBtn = el("button", primaryCls, "Keep remote")
    keepRemoteBtn.type = "button"
    keepRemoteBtn.dataset.action = "overview-conflict-remote"
    keepRemoteBtn.addEventListener("click", () => callbacks.onResolveConflict?.(conflict, "remote"))
    top.appendChild(keepRemoteBtn)
  } else {
    const diffBtn = el("button", primaryCls, "Inspect diff")
    diffBtn.type = "button"
    diffBtn.dataset.action = "overview-conflict-diff"
    diffBtn.addEventListener("click", () => callbacks.onInspectConflict?.(conflict))
    top.appendChild(diffBtn)
  }
  card.appendChild(top)

  const split = el("div", "lc-rat-conflict-split")
  split.dataset.conflictSummary = conflict.conflictId
  const comparison = formatConflictComparisonLine(conflict, nowMs)
  const vsParts = comparison ? comparison.split(" vs ") : []
  if (vsParts.length === 2) {
    const left = el("span", "lc-rat-conflict-side")
    left.appendChild(el("strong", "", "Board"))
    left.appendChild(el("span", "", vsParts[0]!.replace(/^Board:\s*/i, "")))
    split.appendChild(left)
    const vs = el("span", "lc-rat-conflict-vs")
    vs.setAttribute("aria-hidden", "true")
    vs.appendChild(makeStructureIcon("conflict"))
    split.appendChild(vs)
    const right = el("span", "lc-rat-conflict-side")
    right.appendChild(el("strong", "", "Local"))
    const rightTail = [vsParts[1]!.replace(/^Local:\s*/i, ""), conflict.shortId].filter(Boolean).join(" · ")
    right.appendChild(el("span", "", rightTail))
    split.appendChild(right)
  } else {
    const single = el("span", "lc-rat-conflict-side")
    single.appendChild(el("strong", "", "Conflict"))
    single.appendChild(
      el("span", "", [truncateText(conflict.reason, 72), conflict.shortId, formatRelativeTime(conflict.at, nowMs)].filter(Boolean).join(" · ")),
    )
    split.appendChild(single)
  }
  card.appendChild(split)
  return card
}
