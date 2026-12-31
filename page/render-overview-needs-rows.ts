import { el, formatRelativeTime, labelForHoldReason, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import { appendIncidentTriageSignalChips } from "./triage-badges.js"
import {
  appendConflictDecisionContext,
  makeVerificationProgressChip,
  openHoldsOf,
  renderPredecessorPillsRow,
  renderTaskChecksPreview,
} from "./render-decision-context.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import type { IncidentOverviewItem } from "./render-incidents.js"
import type { OverviewNeedsCallbacks } from "./render-overview-needs.js"
import type { LiveRequestItem } from "./render-requests.js"
import type { TaskOverviewItem } from "./types.js"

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

function snippetForBlockedTask(task: TaskOverviewItem): string {
  if (task.veto?.reason) return `Veto: ${truncateText(task.veto.reason, 180)}`
  if (task.veto) return "Developer veto active — inspect details for CLI unveto command."
  if (task.unresolvedBlockersCount > 0) {
    const unresolved = (task.predecessors ?? []).filter((p) => p.status !== "resolved")
    if (unresolved.length > 0) {
      const ongoingCount = unresolved.filter((p) => p.effectiveStatus === "ongoing").length
      const blockedCount = unresolved.filter((p) => p.effectiveStatus === "blocked").length
      if (blockedCount > 0) {
        return `Upstream blocker needs attention (${blockedCount} blocked, ${unresolved.length} unresolved).`
      }
      if (ongoingCount === unresolved.length) {
        return `Waiting on ${ongoingCount} ongoing predecessor session${ongoingCount === 1 ? "" : "s"} — no immediate action needed.`
      }
    }
    if (task.latestNote?.text) return truncateText(task.latestNote.text, 160)
    return `Waiting on ${task.unresolvedBlockersCount} unresolved blocking task${task.unresolvedBlockersCount === 1 ? "" : "s"}.`
  }
  if (task.latestNote?.text) return truncateText(task.latestNote.text, 180)
  return "Manually blocked — open to unblock or hand to an agent."
}

export function renderIncidentNeedRow(
  inc: IncidentOverviewItem,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
): HTMLLIElement {
  const li = el("li", "overview-action-item is-compact")
  li.dataset.attentionKind = "incident"

  const main = el("div", "overview-item-main")
  const meta = el("div", "chip-row")
  meta.appendChild(makeTelemetryTag(`Incident · ${inc.severity}`, "st-drifted"))
  const proj = el("span", "lc-kind-badge is-quiet", inc.project)
  proj.dataset.kind = "system"
  meta.appendChild(proj)
  appendIncidentTriageSignalChips(meta, inc.triageSignals)
  meta.appendChild(el("span", "lc-small-print", formatRelativeTime(inc.updatedAt, nowMs)))
  main.appendChild(meta)

  const titleBtn = el("button", "lc-text-button overview-item-title", inc.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectIncident(inc))
  main.appendChild(titleBtn)
  if (inc.rootCause) main.appendChild(el("p", "lc-small-print overview-snippet", truncateText(inc.rootCause, 150)))
  li.appendChild(main)

  const actions = el("div", "overview-row-actions")
  const firstTask = inc.remediationTasks[0]
  if (firstTask) {
    const taskBtn = el("button", "lc-button lc-button-small", `Task ${firstTask.shortId}`)
    taskBtn.type = "button"
    taskBtn.addEventListener("click", () => callbacks.onSelectTask(firstTask.id))
    actions.appendChild(taskBtn)
  }
  const openBtn = el("button", "lc-button lc-button-small", "Inspect")
  openBtn.type = "button"
  openBtn.addEventListener("click", () => callbacks.onSelectIncident(inc))
  actions.appendChild(openBtn)
  li.appendChild(actions)
  return li
}

export function renderConflictNeedRow(
  conflict: ParkedConflictSummary,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
): HTMLLIElement {
  const li = el("li", "overview-action-item is-compact")
  li.dataset.attentionKind = "conflict"
  li.dataset.conflictId = conflict.conflictId

  const main = el("div", "overview-item-main")
  const meta = el("div", "chip-row")
  meta.appendChild(makeTelemetryTag("Sync conflict", "st-stale"))
  meta.appendChild(makeMetaChip(conflict.db, "warn"))
  if (conflict.shortId) meta.appendChild(el("span", "lc-mono lc-small-print", conflict.shortId))
  main.appendChild(meta)

  const label = conflict.title ?? conflict.shortId ?? conflict.recordId
  if (callbacks.onInspectConflict) {
    const titleBtn = el("button", "lc-text-button overview-item-title", label)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onInspectConflict?.(conflict))
    main.appendChild(titleBtn)
  } else if (conflict.db === "tasks") {
    const titleBtn = el("button", "lc-text-button overview-item-title", label)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectTask(conflict.recordId))
    main.appendChild(titleBtn)
  } else {
    main.appendChild(el("div", "overview-item-title", label))
  }
  appendConflictDecisionContext(meta, main, conflict, nowMs)
  meta.appendChild(el("span", "lc-small-print", formatRelativeTime(conflict.at, nowMs)))
  li.appendChild(main)

  const actions = el("div", "overview-row-actions")
  if (callbacks.onInspectConflict) {
    const diffBtn = el("button", "lc-button lc-button-small", "Inspect diff")
    diffBtn.type = "button"
    diffBtn.dataset.action = "overview-conflict-diff"
    diffBtn.addEventListener("click", () => callbacks.onInspectConflict?.(conflict))
    actions.appendChild(diffBtn)
  }
  const preferRemote = Boolean(conflict.diff?.remoteClosed && conflict.diff?.metadataOnlyLocal)
  const keepRemoteBtn = el(
    "button",
    `lc-button lc-button-small${preferRemote ? " lc-button-primary" : ""}`,
    "Keep remote",
  )
  keepRemoteBtn.type = "button"
  keepRemoteBtn.dataset.action = "overview-conflict-remote"
  keepRemoteBtn.addEventListener("click", () => callbacks.onResolveConflict?.(conflict, "remote"))
  actions.appendChild(keepRemoteBtn)

  const keepLocalBtn = el("button", "lc-button lc-button-small", "Keep local")
  keepLocalBtn.type = "button"
  keepLocalBtn.dataset.action = "overview-conflict-local"
  keepLocalBtn.addEventListener("click", () => callbacks.onResolveConflict?.(conflict, "local"))
  actions.appendChild(keepLocalBtn)
  li.appendChild(actions)
  return li
}

export function renderBlockedTaskNeedRow(
  task: TaskOverviewItem,
  nowMs: number,
  callbacks: OverviewNeedsCallbacks,
): HTMLLIElement {
  const li = el("li", "overview-action-item is-compact")
  li.dataset.attentionKind = "blocked"

  const main = el("div", "overview-item-main")
  const meta = el("div", "chip-row")
  meta.appendChild(makeTelemetryTag(task.veto ? "Vetoed" : "Blocked", "st-drifted"))
  meta.appendChild(el("span", "lc-mono lc-small-print", task.shortId))
  const proj = el("span", "lc-kind-badge is-quiet", task.project)
  proj.dataset.kind = "system"
  meta.appendChild(proj)
  for (const reason of task.holdReasons.slice(0, 1)) {
    meta.appendChild(makeMetaChip(labelForHoldReason(reason), "bad"))
  }
  const checksChip = makeVerificationProgressChip(task.verificationSummary)
  if (checksChip) meta.appendChild(checksChip)
  meta.appendChild(el("span", "lc-small-print", formatRelativeTime(task.updatedAt, nowMs)))
  main.appendChild(meta)

  const titleBtn = el("button", "lc-text-button overview-item-title", task.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  main.appendChild(titleBtn)
  main.appendChild(el("p", "lc-small-print overview-snippet", snippetForBlockedTask(task)))
  const checksPreview = renderTaskChecksPreview(task, callbacks.onSelectTask)
  if (checksPreview) main.appendChild(checksPreview)
  const predsRow = renderPredecessorPillsRow(task.predecessors, callbacks.onSelectTask, () => callbacks.onSelectTask(task.id))
  if (predsRow) main.appendChild(predsRow)
  const linksRow = renderTaskLinkChipsRow(task.links, {
    maxInline: 3,
    onShowMore: () => callbacks.onSelectTask(task.id),
  })
  if (linksRow) main.appendChild(linksRow)
  li.appendChild(main)

  const actions = el("div", "overview-row-actions")
  const isDirectManualUnblock =
    !task.veto && task.holdReasons.includes("manual-block") && task.unresolvedBlockersCount === 0
  const actionLabel = isDirectManualUnblock
    ? "Unblock…"
    : task.unresolvedBlockersCount > 0
      ? "View blockers"
      : "Details"
  const detailsBtn = el("button", "lc-button lc-button-small", actionLabel)
  detailsBtn.type = "button"
  detailsBtn.dataset.action = isDirectManualUnblock ? "blocked-unblock" : "blocked-details"
  detailsBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  actions.appendChild(detailsBtn)
  li.appendChild(actions)
  return li
}
