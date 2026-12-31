import { el, formatRelativeTime, labelForHoldReason, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import { appendIncidentTriageSignalChips } from "./triage-badges.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import type { IncidentOverviewItem } from "./render-incidents.js"
import type { OverviewNeedsCallbacks } from "./render-overview-needs.js"
import type { TaskOverviewItem } from "./types.js"

function snippetForBlockedTask(task: TaskOverviewItem): string {
  if (task.veto?.reason) return `Veto: ${truncateText(task.veto.reason, 150)}`
  if (task.veto) return "Developer veto active — inspect details for CLI unveto command."
  if (task.unresolvedBlockersCount > 0) {
    return `Waiting on ${task.unresolvedBlockersCount} unresolved blocking task${task.unresolvedBlockersCount === 1 ? "" : "s"}.`
  }
  if (task.latestNote?.text) return truncateText(task.latestNote.text, 150)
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
  meta.appendChild(el("span", "lc-small-print", formatRelativeTime(conflict.at, nowMs)))
  main.appendChild(meta)

  const label = conflict.title ?? conflict.shortId ?? conflict.recordId
  if (conflict.db === "tasks") {
    const titleBtn = el("button", "lc-text-button overview-item-title", label)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectTask(conflict.recordId))
    main.appendChild(titleBtn)
  } else {
    main.appendChild(el("div", "overview-item-title", label))
  }
  main.appendChild(el("p", "lc-small-print overview-snippet", truncateText(conflict.reason, 150)))
  li.appendChild(main)

  const actions = el("div", "overview-row-actions")
  const keepRemoteBtn = el("button", "lc-button lc-button-small", "Keep remote")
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
  main.appendChild(meta)

  const titleBtn = el("button", "lc-text-button overview-item-title", task.title)
  titleBtn.type = "button"
  titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
  main.appendChild(titleBtn)
  main.appendChild(el("p", "lc-small-print overview-snippet", snippetForBlockedTask(task)))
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
