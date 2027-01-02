import {
  el,
  formatRelativeTime,
  makeMetaChip,
  makeTelemetryTag,
  truncateText,
} from "./element.js"
import { isSafeExternalUrl } from "./render-links.js"
import { makeStructureIcon } from "./structure-icons.js"
import type { WorkerStatusView } from "./types.js"

export interface PartitionedWorkers {
  /** Degraded or stale workers needing operator attention inside `Needs your action`. */
  readonly alerting: readonly WorkerStatusView[]
  /** Healthy workers actively executing inside `Running now`. */
  readonly running: readonly WorkerStatusView[]
  /** Healthy idle or paused workers folded quietly inside `Running now`. */
  readonly idle: readonly WorkerStatusView[]
}

/** Partition external workers by operational state for unified `Overview` placement (`SRQ-RAT-231`). */
export function partitionWorkers(workers: readonly WorkerStatusView[] | undefined): PartitionedWorkers {
  if (!workers || workers.length === 0) return { alerting: [], running: [], idle: [] }
  const alerting: WorkerStatusView[] = []
  const running: WorkerStatusView[] = []
  const idle: WorkerStatusView[] = []
  for (const w of workers) {
    if (w.stale || w.state === "degraded") alerting.push(w)
    else if (w.state === "running") running.push(w)
    else idle.push(w)
  }
  return { alerting, running, idle }
}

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

function makeWorkerTitleNode(worker: WorkerStatusView): HTMLElement {
  if (isSafeExternalUrl(worker.url)) {
    const link = el("a", "lc-rat-ticket-title overview-item-title worker-label-link", worker.label)
    link.href = worker.url.trim()
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    link.title = worker.url
    return link
  }
  return el("div", "lc-rat-ticket-title overview-item-title", worker.label)
}

/** Render one `degraded` or `stale` external worker as a squared hardware alert card (`lc-rat-activity`). */
export function renderWorkerAlertNeedRow(
  worker: WorkerStatusView,
  nowMs: number,
  callbacks: { readonly onSelectTask: (taskId: string) => void },
  isPrimaryRow = false,
): HTMLElement {
  const card = el("article", "lc-rat-activity worker-status-row")
  card.dataset.kind = "worker"
  card.dataset.tone = "bad"
  card.dataset.attentionKind = "worker"
  card.dataset.workerId = worker.id
  card.dataset.workerState = worker.state
  card.dataset.workerStale = worker.stale ? "1" : "0"

  const body = el("div", "lc-rat-activity-body")
  body.appendChild(makeWorkerTitleNode(worker))

  const badge = workerStateBadge(worker)
  const reason = worker.summary
    ? `${badge.label}: ${truncateText(worker.summary, 64)}`
    : worker.stale
      ? `Stale (>${worker.effectiveStaleAfterSeconds}s without heartbeat)`
      : "Degraded health"
  const meta = el("div", "lc-rat-activity-meta")
  meta.appendChild(makeStructureIcon("workers"))
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = "bad"
  meta.appendChild(dot)
  const parts = [
    reason,
    worker.host ? `@ ${worker.host}` : undefined,
    worker.activeTaskShortId,
    formatRelativeTime(worker.heartbeatAt, nowMs),
  ].filter((p): p is string => Boolean(p))
  meta.appendChild(el("span", "", parts.join(" · ")))
  body.appendChild(meta)
  card.appendChild(body)

  if (worker.activeTaskId) {
    const btn = el("button", `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`, "Open task")
    btn.type = "button"
    btn.dataset.action = "worker-open-task"
    btn.addEventListener("click", () => callbacks.onSelectTask(worker.activeTaskId!))
    card.appendChild(btn)
  } else if (isSafeExternalUrl(worker.url)) {
    const link = el("a", `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`, "Open ↗")
    link.href = worker.url.trim()
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    card.appendChild(link)
  } else {
    card.appendChild(makeTelemetryTag(badge.label, badge.cls))
  }
  return card
}

/** Render one actively `running` external worker as a squared hardware plate inside `Running now`. */
export function renderRunningWorkerRow(
  worker: WorkerStatusView,
  nowMs: number,
  callbacks: { readonly onSelectTask: (taskId: string) => void },
): HTMLElement {
  const card = el("article", "lc-rat-activity worker-status-row")
  card.dataset.kind = "worker"
  card.dataset.runningKind = "worker"
  card.dataset.workerId = worker.id
  card.dataset.workerState = worker.state
  card.dataset.workerStale = "0"

  const body = el("div", "lc-rat-activity-body")
  body.appendChild(makeWorkerTitleNode(worker))

  const meta = el("div", "lc-rat-activity-meta")
  meta.appendChild(makeStructureIcon("workers"))
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = "good"
  meta.appendChild(dot)
  const parts = [
    worker.summary ? truncateText(worker.summary, 48) : "Running",
    worker.host ? `@ ${worker.host}` : undefined,
    worker.activeTaskShortId,
    formatRelativeTime(worker.heartbeatAt, nowMs),
  ].filter((p): p is string => Boolean(p))
  meta.appendChild(el("span", "", parts.join(" · ")))
  body.appendChild(meta)
  card.appendChild(body)

  if (worker.activeTaskId) {
    const btn = el("button", "lc-button lc-button-small", "Open task")
    btn.type = "button"
    btn.addEventListener("click", () => callbacks.onSelectTask(worker.activeTaskId!))
    card.appendChild(btn)
  } else if (isSafeExternalUrl(worker.url)) {
    const link = el("a", "lc-button lc-button-small", "Open ↗")
    link.href = worker.url.trim()
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    card.appendChild(link)
  }
  return card
}

/** Render a quiet collapsed disclosure for healthy `idle` / `paused` external workers inside `Running now`. */
export function renderIdleWorkersDisclosure(
  idleWorkers: readonly WorkerStatusView[],
  nowMs: number,
  callbacks: { readonly onSelectTask: (taskId: string) => void },
): HTMLDetailsElement | undefined {
  if (idleWorkers.length === 0) return undefined
  const pausedCount = idleWorkers.filter((w) => w.state === "paused").length
  const idleCount = idleWorkers.length - pausedCount
  const labelLead =
    pausedCount > 0 && idleCount > 0
      ? `Idle / paused external workers (${idleWorkers.length})`
      : pausedCount > 0
        ? `Paused external worker${pausedCount === 1 ? "" : "s"} (${pausedCount})`
        : `Idle external worker${idleCount === 1 ? "" : "s"} (${idleCount})`
  const names = idleWorkers.slice(0, 2).map((w) => w.label).join(", ")
  const newest = idleWorkers.map((w) => w.heartbeatAt).sort((a, b) => b.localeCompare(a))[0]
  const summaryText = [labelLead, names, newest ? `heartbeat ${formatRelativeTime(newest, nowMs)}` : undefined]
    .filter(Boolean)
    .join(" · ")

  const fold = el("details", "lc-disclosure is-compact overview-idle-workers-fold")
  fold.dataset.overviewSection = "workers"
  fold.dataset.workersFolded = "1"
  fold.setAttribute("aria-label", "Idle or paused external workers")
  fold.open = false
  fold.appendChild(el("summary", "", summaryText))

  const body = el("div", "lc-disclosure-body")
  body.appendChild(
    el(
      "p",
      "lc-small-print overview-workers-note",
      "External workers reporting heartbeats from outside local IDE sessions, currently idle or paused and ready for work.",
    ),
  )
  const list = el("ul", "lc-row-list overview-action-list")
  for (const worker of idleWorkers) {
    const li = el("li", "overview-action-item is-compact worker-status-row")
    li.dataset.workerId = worker.id
    li.dataset.workerState = worker.state
    li.dataset.workerStale = "0"
    const main = el("div", "overview-item-main")
    const meta = el("div", "chip-row")
    const badge = workerStateBadge(worker)
    meta.appendChild(makeTelemetryTag(badge.label, badge.cls))
    if (isSafeExternalUrl(worker.url)) {
      const link = el("a", "lc-docs-link worker-label-link", worker.label)
      link.href = worker.url.trim()
      link.target = "_blank"
      link.rel = "noopener noreferrer"
      meta.appendChild(link)
    } else {
      meta.appendChild(el("strong", "worker-label-text", worker.label))
    }
    if (worker.host) meta.appendChild(makeMetaChip(`@ ${worker.host}`))
    for (const attr of (worker.attributes ?? []).slice(0, 6)) {
      meta.appendChild(makeMetaChip(attr.value, undefined, attr.label))
    }
    meta.appendChild(el("span", "lc-small-print", formatRelativeTime(worker.heartbeatAt, nowMs)))
    main.appendChild(meta)
    if (worker.summary) main.appendChild(el("p", "lc-small-print overview-snippet", worker.summary))
    if (worker.activeTaskId) {
      const taskBtn = el(
        "button",
        "lc-text-button lc-small-print overview-linked-task-btn",
        worker.activeTaskShortId ?? worker.activeTaskId,
      )
      taskBtn.type = "button"
      taskBtn.addEventListener("click", () => callbacks.onSelectTask(worker.activeTaskId!))
      main.appendChild(taskBtn)
    }
    li.appendChild(main)
    list.appendChild(li)
  }
  body.appendChild(list)
  fold.appendChild(body)
  return fold
}
