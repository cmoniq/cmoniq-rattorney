import type { ConflictKeepChoice } from "./action-client.js"
import { el, formatRelativeTime } from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import { getActiveDispatcher, type LaunchQuotapusSummary } from "./launch-types.js"
import { correlateRunningWithLive } from "./live-task-relation.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import type { IncidentOverviewItem, IncidentOverviewResponse } from "./render-incidents.js"
import { renderOverviewFooter } from "./render-overview-footer.js"
import { compareRecentlyClosed, renderOverviewClosedZone } from "./render-overview-closed.js"
import {
  phaseBadgeForLive,
  renderOverviewNeedsSection,
  type OverviewStaleActionResult,
} from "./render-overview-needs.js"
import { isPassiveOngoingBlockedTask, makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import { compareReadyForHost, renderOverviewReadyZone } from "./render-overview-ready.js"
import type { LiveRequestItem, LiveRequestsResponse } from "./render-requests.js"
import {
  partitionWorkers,
  renderIdleWorkersDisclosure,
  renderRunningWorkerRow,
} from "./render-workers-strip.js"
import { makeStructureIcon } from "./structure-icons.js"
import {
  deriveTaskVisualState,
  makeTaskStatePill,
  makeTaskybaraRunnerBadge,
  resolveOngoingExecution,
} from "./task-state-presentation.js"
import type { TaskOverviewItem, TaskOverviewResponse, ViewMode, WorkerStatusView } from "./types.js"

const MAX_OVERVIEW_RUNNING = 3
const ACTIVE_LIVE_WINDOW_MS = 2 * 60 * 60_000

export { phaseBadgeForLive }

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

export interface OverviewAttentionCounts {
  readonly active: number
  readonly stale: number
}

/** Compute active (excluding passive ongoing-blocked tasks) vs stale attention counts for the `Overview` tab badge. */
export function computeOverviewAttentionCounts(input: {
  readonly overview: TaskOverviewResponse | null
  readonly liveNeedsAttention: number
  readonly liveStaleNeedsAttention?: number
  readonly activeIncidents: number
  readonly degradedWorkers?: number
}): OverviewAttentionCounts {
  const blockedTotal = input.overview?.counts.byEffectiveStatus.blocked ?? input.overview?.counts.blocked ?? 0
  const passiveBlocked = (input.overview?.tasks ?? []).filter(
    (item) => effectiveStatusOf(item) === "blocked" && isPassiveOngoingBlockedTask(item),
  ).length
  const actionableBlocked = Math.max(0, blockedTotal - passiveBlocked)
  const parkedConflicts = input.overview?.backend?.offline?.parkedConflicts ?? 0
  const stale = Math.max(0, Math.min(input.liveNeedsAttention, input.liveStaleNeedsAttention ?? 0))
  const activeLive = Math.max(0, input.liveNeedsAttention - stale)
  const degraded = Math.max(0, input.degradedWorkers ?? 0)
  return { active: activeLive + actionableBlocked + parkedConflicts + input.activeIncidents + degraded, stale }
}

/** Compute the unified active `Needs your action` count badged on the `Overview` workspace tab. */
export function computeOverviewAttentionCount(input: {
  readonly overview: TaskOverviewResponse | null
  readonly liveNeedsAttention: number
  readonly liveStaleNeedsAttention?: number
  readonly activeIncidents: number
  readonly degradedWorkers?: number
}): number {
  return computeOverviewAttentionCounts(input).active
}

/**
 * Render the calm Ligne Claire Cardstock & Speech `Overview` workspace (`SRQ-RAT-195`, `SRQ-RAT-212`, `SRQ-RAT-231`):
 * external Drafting Copper section headers frame artifacts directly on the drafting grid (zero nested
 * double borders, zero kind-badge tags): comic speech balloons for live requests, perforated cardstock
 * tickets for tasks, split slips for sync conflicts, flat dashed blueprint note for `No action needed`,
 * recessed archival slip for `Optional cleanup`, rounded session vs squared worker plates in `Running now`,
 * recently closed mini-tickets in `Last closed`, and compact mini-tickets in `Ready to start`.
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

  const readyTasks = tasks
    .filter((item) => effectiveStatusOf(item) === "open")
    .sort(compareReadyForHost(localHost))
  const closedTasks = tasks
    .filter((item) => effectiveStatusOf(item) === "closed")
    .sort(compareRecentlyClosed)
  const activeDispatcher = getActiveDispatcher(input.overview?.launcher)
  const runningCorrelation = correlateRunningWithLive(
    tasks,
    input.live?.sessions ?? [],
    nowMs,
    ACTIVE_LIVE_WINDOW_MS,
    activeDispatcher,
    input.workers,
  )
  const { running: runningWorkers, idle: idleWorkers } = partitionWorkers(input.workers)
  const correlatedWorkerIds = new Set(
    runningCorrelation.externalOngoingTasks.map((e) => e.worker?.id).filter((id): id is string => Boolean(id)),
  )
  const standaloneRunningWorkers = runningWorkers.filter((w) => !correlatedWorkerIds.has(w.id))
  const runningCount =
    runningCorrelation.liveSessions.length +
    runningCorrelation.externalOngoingTasks.length +
    standaloneRunningWorkers.length

  const aboveFold = el("div", "overview-above-fold")
  aboveFold.appendChild(
    renderOverviewNeedsSection({
      tasks,
      liveRequests: input.live?.requests ?? [],
      incidents: input.incidents?.incidents ?? [],
      parkedConflictsCount: parkedConflicts,
      conflicts,
      ...(input.workers ? { workers: input.workers } : {}),
      ...(localHost ? { localHost } : {}),
      nowMs,
      callbacks,
    }),
  )

  const rightColumn = el("div", "overview-side-rail")

  // Right 1: Running now (rounded sessions + squared workers + compact ongoing tickets + quiet idle fold)
  const runningGroup = el("section", "overview-column-group")
  runningGroup.dataset.overviewSection = "running"
  runningGroup.setAttribute("aria-label", "Currently running live sessions, workers, and tasks")

  const openLiveBtn = el("button", "lc-text-button", "Open Live →")
  openLiveBtn.type = "button"
  openLiveBtn.addEventListener("click", callbacks.onOpenLiveWorkspace)
  runningGroup.appendChild(makeOverviewSectionHead({ title: "Running now", count: runningCount, action: openLiveBtn }))

  const runningStack = el("div", "overview-card-stack is-tight")
  if (runningCount === 0) {
    runningStack.appendChild(el("p", "lc-small-print", "No ongoing tasks or active sessions right now."))
  } else {
    let rendered = 0

    const appendLiveSessionCard = (entry: (typeof runningCorrelation.liveSessions)[number]): void => {
      if (rendered >= MAX_OVERVIEW_RUNNING) return
      rendered += 1
      const { session: ses, claimedTasks } = entry
      const firstReq = ses.requests[0]
      const card = el("article", "lc-rat-activity")
      card.dataset.kind = "session"
      card.dataset.runningKind = "live-session"
      card.dataset.sessionId = ses.session

      const body = el("div", "lc-rat-activity-body")
      const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", firstReq?.title ?? ses.promptPreview)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onLoadSession(ses.session, firstReq?.id))
      body.appendChild(titleBtn)

      const meta = el("div", "lc-rat-activity-meta")
      meta.appendChild(makeStructureIcon("speech"))
      const dot = el("span", "lc-dot")
      dot.setAttribute("aria-hidden", "true")
      const dotTone = ses.localControl?.status === "busy" ? "warn" : ses.localControl?.running ? "good" : ""
      if (dotTone) dot.dataset.tone = dotTone
      meta.appendChild(dot)
      const runState = ses.localControl?.status === "busy" ? "busy" : ses.localControl?.running ? "idle" : "active"
      const firstTask = claimedTasks[0]
      const firstTaskId = firstTask?.shortId
      const taskSummary =
        claimedTasks.length > 1 && firstTaskId
          ? `${claimedTasks.length} tasks (${firstTaskId})`
          : firstTaskId
      const firstExec = firstTask
        ? resolveOngoingExecution(firstTask, {
            ...(localHost ? { localHost } : {}),
            ...(input.workers ? { workers: input.workers } : {}),
            liveSessions: [ses],
          })
        : undefined
      if (firstExec?.isTaskybara) meta.appendChild(makeTaskybaraRunnerBadge())
      const hostPart = firstExec?.host ? `@ ${firstExec.host}` : localHost ? `@ ${localHost}` : undefined
      const parts = [
        ses.ide ?? "session",
        runState,
        taskSummary,
        hostPart,
        firstExec?.model,
        formatRelativeTime(ses.updatedAt, nowMs),
      ].filter((p): p is string => Boolean(p))
      meta.appendChild(el("span", "", parts.join(" · ")))
      body.appendChild(meta)
      card.appendChild(body)

      const openBtn = el("button", "lc-button lc-button-small", "Open session")
      openBtn.type = "button"
      openBtn.dataset.action = "open-in-live"
      openBtn.addEventListener("click", () => {
        if (callbacks.onOpenLiveSession) callbacks.onOpenLiveSession(ses.session)
        else callbacks.onLoadSession(ses.session, firstReq?.id)
      })
      card.appendChild(openBtn)
      runningStack.appendChild(card)
    }

    const appendExternalOngoingCard = (ext: (typeof runningCorrelation.externalOngoingTasks)[number]): void => {
      if (rendered >= MAX_OVERVIEW_RUNNING) return
      rendered += 1
      const { task } = ext
      const isWorkerTask = ext.kind === "worker" && Boolean(ext.worker)

      const exec = resolveOngoingExecution(task, {
        ...(localHost ? { localHost } : {}),
        ...(input.workers ? { workers: input.workers } : {}),
      })
      if (isWorkerTask) {
        const card = el("article", "lc-rat-activity worker-status-row")
        card.dataset.kind = "worker"
        card.dataset.runningKind = ext.kind
        card.dataset.taskId = task.id

        const body = el("div", "lc-rat-activity-body")
        const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", task.title)
        titleBtn.type = "button"
        titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
        body.appendChild(titleBtn)

        const meta = el("div", "lc-rat-activity-meta")
        meta.appendChild(makeStructureIcon("workers"))
        const dot = el("span", "lc-dot")
        dot.setAttribute("aria-hidden", "true")
        dot.dataset.tone = ext.worker!.stale || ext.worker!.state === "degraded" ? "bad" : "good"
        meta.appendChild(dot)
        if (exec.isTaskybara) meta.appendChild(makeTaskybaraRunnerBadge())
        meta.appendChild(
          el(
            "span",
            "",
            [
              ext.label,
              task.shortId,
              exec.host ? `@ ${exec.host}` : undefined,
              exec.model,
              formatRelativeTime(ext.worker!.heartbeatAt, nowMs),
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        )
        body.appendChild(meta)
        card.appendChild(body)

        const btn = el("button", "lc-button lc-button-small", "Details")
        btn.type = "button"
        btn.addEventListener("click", () => callbacks.onSelectTask(task.id))
        card.appendChild(btn)
        runningStack.appendChild(card)
        return
      }

      const visualState = deriveTaskVisualState(task)
      const ticket = el("article", "lc-rat-ticket is-ready")
      ticket.dataset.runningKind = ext.kind
      ticket.dataset.taskId = task.id
      ticket.dataset.taskState = visualState
      const body = el("div", "lc-rat-ticket-body")
      const titleBtn = el("button", "lc-rat-ticket-title overview-item-title", task.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      body.appendChild(titleBtn)
      const meta = el("div", "lc-rat-ticket-meta")
      meta.appendChild(makeTaskStatePill(visualState))
      if (exec.isTaskybara) meta.appendChild(makeTaskybaraRunnerBadge())
      meta.appendChild(el("span", "lc-mono", task.shortId))
      const metaTail = [
        ext.label,
        exec.host && !ext.label.includes(exec.host) ? `@ ${exec.host}` : undefined,
        exec.model,
        formatRelativeTime(task.updatedAt, nowMs),
      ]
        .filter(Boolean)
        .join(" · ")
      meta.appendChild(el("span", "", `· ${metaTail}`))
      body.appendChild(meta)
      ticket.appendChild(body)

      const stub = el("div", "lc-rat-ticket-stub")
      if (visualState === "stale-lease") {
        const reclaimBtn = el("button", "lc-button lc-button-small", "Reclaim…")
        reclaimBtn.type = "button"
        reclaimBtn.dataset.action = "overview-reclaim"
        reclaimBtn.addEventListener("click", () => callbacks.onLaunchTask(task))
        stub.appendChild(reclaimBtn)
      } else {
        const btn = el("button", "lc-button lc-button-small", "Details")
        btn.type = "button"
        btn.dataset.action = "overview-ongoing-details"
        btn.addEventListener("click", () => callbacks.onSelectTask(task.id))
        stub.appendChild(btn)
      }
      ticket.appendChild(stub)
      runningStack.appendChild(ticket)
    }

    for (const entry of runningCorrelation.liveSessions.filter((e) => e.claimedTasks.length > 0)) appendLiveSessionCard(entry)
    for (const ext of runningCorrelation.externalOngoingTasks.filter((e) => e.kind !== "expired-lease")) appendExternalOngoingCard(ext)
    for (const worker of standaloneRunningWorkers) {
      if (rendered >= MAX_OVERVIEW_RUNNING) break
      rendered += 1
      runningStack.appendChild(renderRunningWorkerRow(worker, nowMs, { onSelectTask: callbacks.onSelectTask }))
    }
    for (const entry of runningCorrelation.liveSessions.filter((e) => e.claimedTasks.length === 0)) appendLiveSessionCard(entry)
    for (const ext of runningCorrelation.externalOngoingTasks.filter((e) => e.kind === "expired-lease")) appendExternalOngoingCard(ext)

    if (runningCount > rendered) {
      const moreRow = el("div", "chip-row overview-overflow-row")
      const moreBtn = el("button", "lc-text-button", `View all ${runningCount} running in Live →`)
      moreBtn.type = "button"
      moreBtn.addEventListener("click", callbacks.onOpenLiveWorkspace)
      moreRow.appendChild(moreBtn)
      runningStack.appendChild(moreRow)
    }
  }
  const idleWorkersFold = renderIdleWorkersDisclosure(idleWorkers, nowMs, { onSelectTask: callbacks.onSelectTask })
  if (idleWorkersFold) runningStack.appendChild(idleWorkersFold)
  runningGroup.appendChild(runningStack)
  rightColumn.appendChild(runningGroup)

  // Right 2: Last closed (recently closed compact perforated mini-tickets)
  rightColumn.appendChild(renderOverviewClosedZone(closedTasks, nowMs, callbacks))

  // Right 3: Ready to start (compact perforated mini-tickets)
  rightColumn.appendChild(renderOverviewReadyZone(readyTasks, callbacks))
  aboveFold.appendChild(rightColumn)
  container.appendChild(aboveFold)

  // Bottom quiet hairline footer strip
  container.appendChild(renderOverviewFooter(input, callbacks))
}
