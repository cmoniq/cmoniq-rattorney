import type { ConflictKeepChoice } from "./action-client.js"
import { el, formatRelativeTime, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import { getActiveDispatcher, type LaunchQuotapusSummary } from "./launch-types.js"
import { correlateRunningWithLive } from "./live-task-relation.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import type { IncidentOverviewItem, IncidentOverviewResponse } from "./render-incidents.js"
import { renderOverviewFooter } from "./render-overview-footer.js"
import {
  phaseBadgeForLive,
  renderOverviewNeedsSection,
  type OverviewStaleActionResult,
} from "./render-overview-needs.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import { formatLocalLiveBadge, primarySessionAction } from "./render-request-ticket.js"
import type { LiveRequestItem, LiveRequestsResponse } from "./render-requests.js"
import { renderWorkersStripSection, workerStateBadge } from "./render-workers-strip.js"
import type { TaskOverviewItem, TaskOverviewResponse, ViewMode, WorkerStatusView } from "./types.js"

const MAX_OVERVIEW_READY = 5
const MAX_OVERVIEW_RUNNING = 5
const ACTIVE_LIVE_WINDOW_MS = 2 * 60 * 60_000

export interface OverviewRenderInput {
  readonly overview: TaskOverviewResponse | null
  readonly live: LiveRequestsResponse | null
  readonly incidents: IncidentOverviewResponse | null
  readonly quotapus: LaunchQuotapusSummary | null
  readonly workers?: readonly WorkerStatusView[]
  readonly nowMs?: number
}

export interface OverviewCallbacks {
  readonly onSelectTask: (taskId: string) => void
  readonly onLaunchTask: (task: TaskOverviewItem) => void
  readonly onHandBackTask: (task: TaskOverviewItem) => void
  readonly onSelectLiveRequest: (req: LiveRequestItem) => void
  readonly onAcceptLiveRequest?: (req: LiveRequestItem) => void
  readonly onDismissLiveRequest?: (req: LiveRequestItem) => Promise<OverviewStaleActionResult> | void
  readonly onDismissStaleRequests?: (requests: readonly LiveRequestItem[]) => Promise<OverviewStaleActionResult> | void
  readonly onLoadSession: (sessionId: string, highlightRequestId?: string) => void
  readonly onOpenLiveSession?: (sessionId: string) => void
  readonly onFocusSession?: (sessionId: string, ide?: string) => void
  readonly onResumeSession: (sessionId: string, ide?: string) => void
  readonly onSelectIncident: (inc: IncidentOverviewItem) => void
  readonly onResolveConflict?: (conflict: ParkedConflictSummary, keep: ConflictKeepChoice) => void
  readonly onInspectConflict?: (conflict: ParkedConflictSummary) => void
  readonly onOpenLiveAttention: () => void
  readonly onOpenLiveWorkspace: () => void
  readonly onOpenTasksFilter: (preset: "all" | "human" | "open" | "waiting" | "backlog") => void
  readonly onSwitchView: (view: ViewMode) => void
  readonly onOpenBackend: () => void
  readonly onOpenQuotapus: () => void
}

function compareReadyForHost(localHost: string | undefined): (a: TaskOverviewItem, b: TaskOverviewItem) => number {
  const normalized = localHost?.trim()
  const score = (task: TaskOverviewItem): number => {
    const targetHost = task.handoff?.host ?? task.delivery?.host
    const hostScore = !targetHost ? 1 : normalized && targetHost === normalized ? 0 : 2
    const agentHandoffBoost = task.handoff?.to === "agent" ? 0 : 1
    return hostScore * 10 + agentHandoffBoost
  }
  return (a, b) => score(a) - score(b) || b.updatedAt.localeCompare(a.updatedAt)
}

export interface OverviewAttentionCounts {
  readonly active: number
  readonly stale: number
}

/** Compute active vs folded-stale attention counts for the `Overview` tab badge (`SRQ-RAT-212`, `SRQ-RAT-218`). */
export function computeOverviewAttentionCounts(input: {
  readonly overview: TaskOverviewResponse | null
  readonly liveNeedsAttention: number
  readonly liveStaleNeedsAttention?: number
  readonly activeIncidents: number
}): OverviewAttentionCounts {
  const blockedTotal = input.overview?.counts.byEffectiveStatus.blocked ?? input.overview?.counts.blocked ?? 0
  const parkedConflicts = input.overview?.backend?.offline?.parkedConflicts ?? 0
  const stale = Math.max(0, Math.min(input.liveNeedsAttention, input.liveStaleNeedsAttention ?? 0))
  const activeLive = Math.max(0, input.liveNeedsAttention - stale)
  return { active: activeLive + blockedTotal + parkedConflicts + input.activeIncidents, stale }
}

/** Compute the unified active `Needs you` count badged on the `Overview` workspace tab. */
export function computeOverviewAttentionCount(input: {
  readonly overview: TaskOverviewResponse | null
  readonly liveNeedsAttention: number
  readonly liveStaleNeedsAttention?: number
  readonly activeIncidents: number
}): number {
  return computeOverviewAttentionCounts(input).active
}

/**
 * Render the lean `Overview` default landing workspace (`SRQ-RAT-195`, `SRQ-RAT-212`).
 * Surfaces `Needs you now` (Focal #1) above side-by-side `Ready to start` and correlated
 * `Running now` lists (Tier 2) and quiet jump links (Tier 3), with zero filter/KPI chrome.
 */
export function renderOverviewView(
  container: HTMLElement,
  input: OverviewRenderInput,
  callbacks: OverviewCallbacks,
): void {
  container.replaceChildren()
  const nowMs = input.nowMs ?? Date.now()
  const tasks = input.overview?.tasks ?? []
  const localHost = input.overview?.localHost
  const parkedConflicts = input.overview?.backend?.offline?.parkedConflicts ?? 0
  const conflicts = input.overview?.backend?.offline?.conflicts ?? []

  // 1. Focal #1 — Needs you now
  container.appendChild(
    renderOverviewNeedsSection({
      tasks,
      liveRequests: input.live?.requests ?? [],
      incidents: input.incidents?.incidents ?? [],
      parkedConflictsCount: parkedConflicts,
      conflicts,
      ...(localHost ? { localHost } : {}),
      nowMs,
      callbacks,
    }),
  )

  // 1b. Conditional Workers status strip (Option A — omitted completely when zero workers exist)
  const workersStrip = renderWorkersStripSection(input.workers, nowMs, {
    onSelectTask: callbacks.onSelectTask,
  })
  if (workersStrip) container.appendChild(workersStrip)

  // 2. Tier 2 — Ready to start & Running now (2-column desktop split)
  const readyTasks = tasks
    .filter((item) => effectiveStatusOf(item) === "open")
    .sort(compareReadyForHost(localHost))
  const activeDispatcher = getActiveDispatcher(input.overview?.launcher)
  const runningCorrelation = correlateRunningWithLive(
    tasks,
    input.live?.sessions ?? [],
    nowMs,
    ACTIVE_LIVE_WINDOW_MS,
    activeDispatcher,
    input.workers,
  )

  const columns = el("div", "overview-columns")

  // Left: Ready to start
  const readyPanel = el("section", "lc-panel lc-attn-option")
  readyPanel.dataset.overviewSection = "ready"
  readyPanel.setAttribute("aria-label", "Ready tasks to start")

  const readyHead = el("div", "lc-panel-head")
  const readyTitleRow = el("div", "chip-row")
  readyTitleRow.appendChild(el("h2", "", "Ready to start"))
  readyTitleRow.appendChild(el("span", "lc-count", String(readyTasks.length)))
  readyHead.appendChild(readyTitleRow)

  const allTasksBtn = el("button", "lc-text-button", "All tasks →")
  allTasksBtn.type = "button"
  allTasksBtn.addEventListener("click", () => callbacks.onOpenTasksFilter(readyTasks.length > 0 ? "open" : "all"))
  readyHead.appendChild(allTasksBtn)
  readyPanel.appendChild(readyHead)

  const readyBody = el("div", "lc-panel-body overview-panel-body")
  if (readyTasks.length === 0) {
    readyBody.appendChild(el("p", "lc-small-print", "No open tasks ready to start right now."))
  } else {
    const readyList = el("ul", "lc-row-list overview-action-list")
    for (const task of readyTasks.slice(0, MAX_OVERVIEW_READY)) {
      const li = el("li", "overview-action-item is-compact")
      const main = el("div", "overview-item-main")
      const meta = el("div", "chip-row")
      meta.appendChild(el("span", "lc-mono lc-small-print", task.shortId))
      const proj = el("span", "lc-kind-badge is-quiet", task.project)
      proj.dataset.kind = "system"
      meta.appendChild(proj)
      if (task.handoff?.to === "agent") {
        meta.appendChild(makeMetaChip(task.handoff.host ? `@ ${task.handoff.host}` : "Agent", "good", "Handoff"))
      } else if (task.batch) {
        meta.appendChild(makeMetaChip(task.batch.model, "accent", "Batch"))
      }
      main.appendChild(meta)

      const titleBtn = el("button", "lc-text-button overview-item-title", task.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      main.appendChild(titleBtn)
      li.appendChild(main)

      const actions = el("div", "overview-row-actions")
      const launchBtn = el("button", "lc-button lc-button-small", "Launch")
      launchBtn.type = "button"
      launchBtn.dataset.action = "overview-launch"
      launchBtn.addEventListener("click", () => callbacks.onLaunchTask(task))
      actions.appendChild(launchBtn)
      li.appendChild(actions)
      readyList.appendChild(li)
    }
    readyBody.appendChild(readyList)
  }
  readyPanel.appendChild(readyBody)
  columns.appendChild(readyPanel)

  // Right: Running now (correlated with Live sessions + external supervisor/off-live ongoing tasks)
  const totalLiveClaimedTasks = runningCorrelation.liveSessions.reduce((acc, entry) => acc + entry.claimedTasks.length, 0)
  const runningCount = runningCorrelation.liveSessions.length + runningCorrelation.externalOngoingTasks.length
  const runningPanel = el("section", "lc-panel lc-attn-option")
  runningPanel.dataset.overviewSection = "running"
  runningPanel.setAttribute("aria-label", "Currently running live sessions and tasks")

  const runningHead = el("div", "lc-panel-head")
  const runningTitleRow = el("div", "chip-row")
  runningTitleRow.appendChild(el("h2", "", "Running now"))
  runningTitleRow.appendChild(el("span", "lc-count", String(runningCount)))
  const runMetaParts: string[] = []
  if (runningCorrelation.liveSessions.length > 0) {
    runMetaParts.push(
      `${runningCorrelation.liveSessions.length} live${totalLiveClaimedTasks > 0 ? ` (${totalLiveClaimedTasks} task${totalLiveClaimedTasks === 1 ? "" : "s"})` : ""}`,
    )
  }
  if (runningCorrelation.externalOngoingTasks.length > 0) {
    const workerCount = runningCorrelation.externalOngoingTasks.filter((e) => e.kind === "worker").length
    const supCount = runningCorrelation.externalOngoingTasks.filter((e) => e.kind === "supervisor").length
    const otherCount = runningCorrelation.externalOngoingTasks.length - workerCount - supCount
    if (workerCount > 0) runMetaParts.push(`${workerCount} worker${workerCount === 1 ? "" : "s"}`)
    if (supCount > 0) runMetaParts.push(`${supCount} ${activeDispatcher ? activeDispatcher.label.toLowerCase() : "autonomous"}`)
    if (otherCount > 0) runMetaParts.push(`${otherCount} off-live`)
  }
  if (runMetaParts.length > 0) {
    runningTitleRow.appendChild(el("span", "lc-small-print", runMetaParts.join(" · ")))
  }
  runningHead.appendChild(runningTitleRow)

  const openLiveBtn = el("button", "lc-text-button", "Open Live →")
  openLiveBtn.type = "button"
  openLiveBtn.addEventListener("click", callbacks.onOpenLiveWorkspace)
  runningHead.appendChild(openLiveBtn)
  runningPanel.appendChild(runningHead)

  const runningBody = el("div", "lc-panel-body overview-panel-body")
  if (runningCount === 0) {
    runningBody.appendChild(el("p", "lc-small-print", "No ongoing tasks or active agent sessions in the last 2 hours."))
  } else {
    const runList = el("ul", "lc-row-list overview-action-list")
    let rendered = 0

    const appendLiveSessionRow = (entry: (typeof runningCorrelation.liveSessions)[number]): void => {
      if (rendered >= MAX_OVERVIEW_RUNNING) return
      rendered += 1
      const { session: ses, claimedTasks } = entry
      const firstReq = ses.requests[0]
      const li = el("li", "overview-action-item is-compact")
      li.dataset.runningKind = "live-session"
      li.dataset.sessionId = ses.session

      const main = el("div", "overview-item-main")
      const meta = el("div", "chip-row")
      meta.appendChild(firstReq ? phaseBadgeForLive(firstReq) : makeTelemetryTag("Working", "st-stale"))
      const liveBadge = formatLocalLiveBadge(ses.localControl)
      if (liveBadge) meta.appendChild(makeMetaChip(liveBadge.label, liveBadge.tone))
      if (ses.ide) meta.appendChild(makeMetaChip(ses.ide, "accent"))
      if (ses.repoName) meta.appendChild(makeMetaChip(ses.repoName))
      if (claimedTasks.length > 0) {
        meta.appendChild(makeMetaChip(`${claimedTasks.length} task${claimedTasks.length === 1 ? "" : "s"}`, "good"))
      }
      meta.appendChild(el("span", "lc-small-print", formatRelativeTime(ses.updatedAt, nowMs)))
      main.appendChild(meta)

      const titleBtn = el("button", "lc-text-button overview-item-title", firstReq?.title ?? ses.promptPreview)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onLoadSession(ses.session, firstReq?.id))
      main.appendChild(titleBtn)

      if (claimedTasks.length > 0) {
        const linked = el("div", "chip-row overview-linked-tasks")
        for (const task of claimedTasks.slice(0, 3)) {
          const taskBtn = el(
            "button",
            "lc-text-button lc-small-print overview-linked-task-btn",
            `${task.shortId} ${truncateText(task.title, 38)}`,
          )
          taskBtn.type = "button"
          taskBtn.title = `${task.shortId} · ${task.project} · ${task.title}`
          taskBtn.dataset.linkedTaskId = task.id
          taskBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
          linked.appendChild(taskBtn)
        }
        if (claimedTasks.length > 3) linked.appendChild(el("span", "lc-small-print", `+${claimedTasks.length - 3} more`))
        main.appendChild(linked)
        const claimedLinks = claimedTasks.flatMap((t) => t.links ?? [])
        const linksRow = renderTaskLinkChipsRow(claimedLinks, {
          maxInline: 3,
          onShowMore: () => callbacks.onSelectTask(claimedTasks[0]!.id),
        })
        if (linksRow) main.appendChild(linksRow)
      }
      li.appendChild(main)

      const actions = el("div", "overview-row-actions")
      const inLiveBtn = el("button", "lc-button lc-button-small", "In Live")
      inLiveBtn.type = "button"
      inLiveBtn.dataset.action = "open-in-live"
      inLiveBtn.addEventListener("click", () => {
        if (callbacks.onOpenLiveSession) callbacks.onOpenLiveSession(ses.session)
        else callbacks.onLoadSession(ses.session, firstReq?.id)
      })
      actions.appendChild(inLiveBtn)
      const primaryAction = primarySessionAction(ses.ide, ses.localControl, true)
      if (primaryAction?.kind === "focus" && callbacks.onFocusSession) {
        const focusBtn = el("button", "lc-button lc-button-small", primaryAction.label)
        focusBtn.type = "button"
        focusBtn.dataset.action = "live-focus-session"
        focusBtn.addEventListener("click", () => callbacks.onFocusSession?.(ses.session, ses.ide))
        actions.appendChild(focusBtn)
      } else if (primaryAction?.kind === "resume" && ses.ide) {
        const resumeBtn = el("button", "lc-button lc-button-small", primaryAction.label)
        resumeBtn.type = "button"
        resumeBtn.addEventListener("click", () => callbacks.onResumeSession(ses.session, ses.ide))
        actions.appendChild(resumeBtn)
      }
      li.appendChild(actions)
      runList.appendChild(li)
    }

    const appendExternalOngoingRow = (ext: (typeof runningCorrelation.externalOngoingTasks)[number]): void => {
      if (rendered >= MAX_OVERVIEW_RUNNING) return
      rendered += 1
      const { task } = ext
      const li = el("li", "overview-action-item is-compact")
      li.dataset.runningKind = ext.kind
      li.dataset.taskId = task.id

      const main = el("div", "overview-item-main")
      const meta = el("div", "chip-row")
      const tagClass =
        ext.worker
          ? workerStateBadge(ext.worker).cls
          : ext.kind === "supervisor"
            ? "st-unimplemented"
            : ext.kind === "expired-lease"
              ? "st-stale"
              : "st-quiet"
      meta.appendChild(makeTelemetryTag(ext.label, tagClass))
      meta.appendChild(el("span", "lc-mono lc-small-print", task.shortId))
      const proj = el("span", "lc-kind-badge is-quiet", task.project)
      proj.dataset.kind = "system"
      meta.appendChild(proj)
      meta.appendChild(el("span", "lc-small-print", formatRelativeTime(task.updatedAt, nowMs)))
      main.appendChild(meta)

      const titleBtn = el("button", "lc-text-button overview-item-title", task.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      main.appendChild(titleBtn)
      main.appendChild(el("p", "lc-small-print overview-snippet", ext.detail))
      const extLinks = renderTaskLinkChipsRow(task.links, {
        maxInline: 3,
        onShowMore: () => callbacks.onSelectTask(task.id),
      })
      if (extLinks) main.appendChild(extLinks)
      li.appendChild(main)

      const actions = el("div", "overview-row-actions")
      const btn = el("button", "lc-button lc-button-small", "Details")
      btn.type = "button"
      btn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      actions.appendChild(btn)
      li.appendChild(actions)
      runList.appendChild(li)
    }

    for (const entry of runningCorrelation.liveSessions.filter((e) => e.claimedTasks.length > 0)) appendLiveSessionRow(entry)
    for (const ext of runningCorrelation.externalOngoingTasks.filter((e) => e.kind !== "expired-lease")) appendExternalOngoingRow(ext)
    for (const entry of runningCorrelation.liveSessions.filter((e) => e.claimedTasks.length === 0)) appendLiveSessionRow(entry)
    for (const ext of runningCorrelation.externalOngoingTasks.filter((e) => e.kind === "expired-lease")) appendExternalOngoingRow(ext)
    runningBody.appendChild(runList)

    if (runningCount > rendered) {
      const moreRow = el("div", "chip-row overview-overflow-row")
      const moreBtn = el("button", "lc-text-button", `View all ${runningCount} running in Live →`)
      moreBtn.type = "button"
      moreBtn.addEventListener("click", callbacks.onOpenLiveWorkspace)
      moreRow.appendChild(moreBtn)
      runningBody.appendChild(moreRow)
    }
  }
  runningPanel.appendChild(runningBody)
  columns.appendChild(runningPanel)
  container.appendChild(columns)

  // 3. Tier 3 — Quiet cockpit footer strip
  container.appendChild(renderOverviewFooter(input, callbacks))
}
