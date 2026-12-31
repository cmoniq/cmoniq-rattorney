import {
  el,
  formatRelativeTime,
  formatTimestamp,
  makeMetaChip,
  makeTelemetryTag,
  truncateText,
} from "./element.js"
import { isSafeExternalUrl } from "./render-links.js"
import type { WorkerStatusView } from "./types.js"

/** Canonical badge label and telemetry tone for one external worker (`SRQ-RAT-231`). */
export function workerStateBadge(worker: WorkerStatusView): { readonly label: string; readonly cls: string } {
  if (worker.stale) return { label: "Stale", cls: "st-drifted" }
  switch (worker.state) {
    case "running":
      return { label: "Running", cls: "st-aligned" }
    case "idle":
      return { label: "Idle", cls: "st-quiet" }
    case "paused":
      return { label: "Paused", cls: "st-stale" }
    case "degraded":
      return { label: "Degraded", cls: "st-drifted" }
  }
}

/**
 * Render the conditional `Workers` status strip on `Overview` (`DESIGN.md` Option A, `SRQ-RAT-231`).
 *
 * Returns `undefined` when zero workers exist so local-only setups render zero extra DOM or height.
 * Stays in `.lc-attn-option` when healthy/idle/paused and promotes to `.lc-attn-primary` when any
 * worker is `degraded` or `stale`.
 */
export function renderWorkersStripSection(
  workers: readonly WorkerStatusView[] | undefined,
  nowMs: number,
  callbacks: { readonly onSelectTask: (taskId: string) => void },
): HTMLElement | undefined {
  if (!workers || workers.length === 0) return undefined

  const hasAlert = workers.some((w) => w.stale || w.state === "degraded")
  const panel = el("section", `lc-panel ${hasAlert ? "lc-attn-primary" : "lc-attn-option"}`)
  panel.dataset.overviewSection = "workers"
  panel.setAttribute("aria-label", "External worker status")

  const head = el("div", "lc-panel-head")
  const left = el("div", "chip-row")
  if (hasAlert) {
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.tone = "bad"
    left.appendChild(dot)
  }
  left.appendChild(el("h2", "", "Workers"))
  const countBadge = el("span", "lc-count", String(workers.length))
  if (hasAlert) countBadge.dataset.tone = "bad"
  left.appendChild(countBadge)

  const staleCount = workers.filter((w) => w.stale).length
  const runningCount = workers.filter((w) => !w.stale && w.state === "running").length
  const pausedCount = workers.filter((w) => !w.stale && w.state === "paused").length
  const degradedCount = workers.filter((w) => !w.stale && w.state === "degraded").length
  const idleCount = workers.length - staleCount - runningCount - pausedCount - degradedCount
  const summaryParts: string[] = []
  if (runningCount > 0) summaryParts.push(`${runningCount} running`)
  if (pausedCount > 0) summaryParts.push(`${pausedCount} paused`)
  if (idleCount > 0) summaryParts.push(`${idleCount} idle`)
  if (degradedCount > 0) summaryParts.push(`${degradedCount} degraded`)
  if (staleCount > 0) summaryParts.push(`${staleCount} stale`)
  if (summaryParts.length > 0) {
    left.appendChild(el("span", "lc-small-print", summaryParts.join(" · ")))
  }
  head.appendChild(left)
  panel.appendChild(head)

  const body = el("div", "lc-panel-body overview-panel-body")
  const list = el("ul", "lc-row-list overview-action-list")

  for (const worker of workers) {
    const li = el("li", "overview-action-item is-compact worker-status-row")
    li.dataset.workerId = worker.id
    li.dataset.workerState = worker.state
    li.dataset.workerStale = worker.stale ? "1" : "0"

    const main = el("div", "overview-item-main")
    const meta = el("div", "chip-row")
    const badge = workerStateBadge(worker)
    meta.appendChild(makeTelemetryTag(badge.label, badge.cls))

    if (isSafeExternalUrl(worker.url)) {
      const link = el("a", "lc-docs-link worker-label-link", worker.label)
      link.href = worker.url.trim()
      link.target = "_blank"
      link.rel = "noopener noreferrer"
      link.title = worker.url
      meta.appendChild(link)
    } else {
      meta.appendChild(el("strong", "worker-label-text", worker.label))
    }

    if (worker.host) {
      meta.appendChild(makeMetaChip(`@ ${worker.host}`))
    }
    for (const attr of (worker.attributes ?? []).slice(0, 6)) {
      meta.appendChild(makeMetaChip(attr.value, undefined, attr.label))
    }
    const hb = el("span", "lc-small-print", formatRelativeTime(worker.heartbeatAt, nowMs))
    hb.title = `Last heartbeat: ${formatTimestamp(worker.heartbeatAt)} (stale after ${worker.effectiveStaleAfterSeconds}s)`
    meta.appendChild(hb)
    main.appendChild(meta)

    if (worker.activeTaskId) {
      const taskRow = el("div", "chip-row overview-linked-tasks")
      const label = worker.activeTaskShortId
        ? `${worker.activeTaskShortId}${worker.activeTaskTitle ? ` ${truncateText(worker.activeTaskTitle, 48)}` : ""}`
        : worker.activeTaskId
      const taskBtn = el("button", "lc-text-button lc-small-print overview-linked-task-btn", label)
      taskBtn.type = "button"
      taskBtn.dataset.workerActiveTask = worker.activeTaskId
      taskBtn.title = worker.activeTaskTitle
        ? `Open active task ${worker.activeTaskShortId ?? worker.activeTaskId}: ${worker.activeTaskTitle}`
        : `Open active task ${worker.activeTaskId}`
      taskBtn.addEventListener("click", () => callbacks.onSelectTask(worker.activeTaskId!))
      taskRow.appendChild(taskBtn)
      main.appendChild(taskRow)
    }

    if (worker.summary) {
      main.appendChild(el("p", "lc-small-print overview-snippet", worker.summary))
    }

    li.appendChild(main)
    list.appendChild(li)
  }

  body.appendChild(list)
  panel.appendChild(body)
  return panel
}
