import type { ConflictKeepChoice } from "./action-client.js"
import { el } from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import type { IncidentOverviewItem } from "./render-incidents.js"
import { attachNeedsCategoryFilter } from "./render-overview-needs-cues.js"
import {
  isPassiveOngoingBlockedTask,
  makeOverviewSectionHead,
  phaseBadgeForLive,
  renderBlockedTaskNeedRow,
  renderConflictNeedRow,
  renderHumanTaskNeedCard,
  renderIncidentNeedRow,
  renderLiveSpeechNeedCard,
  renderPassiveWaitingFold,
} from "./render-overview-needs-rows.js"
import { compareReadyForHost } from "./render-overview-ready.js"
import { partitionOverviewLiveRequests, renderStaleRequestsFold } from "./render-overview-stale.js"
import type { LiveRequestItem } from "./render-requests.js"
import { partitionWorkers, renderWorkerAlertNeedRow } from "./render-workers-strip.js"
import type { TaskOverviewItem, WorkerStatusView } from "./types.js"

export { phaseBadgeForLive }

const MAX_OVERVIEW_LIVE_ATTENTION = 3
const MAX_OVERVIEW_HUMAN_HANDOFFS = 3
const MAX_OVERVIEW_CONFLICTS = 3
const MAX_OVERVIEW_BLOCKED = 2
const MAX_OVERVIEW_INCIDENTS = 2

export interface OverviewStaleActionResult {
  readonly ok: boolean
  readonly detail?: string
}

export interface OverviewNeedsCallbacks {
  readonly onSelectTask: (taskId: string) => void
  readonly onLaunchTask: (task: TaskOverviewItem) => void
  readonly onHandBackTask: (task: TaskOverviewItem) => void
  readonly onSelectLiveRequest: (req: LiveRequestItem) => void
  readonly onAcceptLiveRequest?: (req: LiveRequestItem) => void
  readonly onDismissLiveRequest?: (req: LiveRequestItem) => Promise<OverviewStaleActionResult> | void
  readonly onDismissStaleRequests?: (requests: readonly LiveRequestItem[]) => Promise<OverviewStaleActionResult> | void
  readonly onFocusSession?: (sessionId: string, ide?: string) => void
  readonly onResumeSession: (sessionId: string, ide?: string) => void
  readonly onSelectIncident: (inc: IncidentOverviewItem) => void
  readonly onResolveConflict?: (conflict: ParkedConflictSummary, keep: ConflictKeepChoice) => void
  readonly onInspectConflict?: (conflict: ParkedConflictSummary) => void
  readonly onOpenLiveAttention: () => void
  readonly onOpenTasksFilter: (preset: "all" | "human" | "open" | "waiting" | "backlog") => void
  readonly onOpenBackend: () => void
}

/**
 * Render the left-column Actionability Ladder on `Overview` (`SRQ-RAT-212`, `SRQ-RAT-214`,
 * `SRQ-RAT-218`, `SRQ-RAT-231`):
 * 1. `Needs your action` — strictly user-actionable artifacts resting directly on the drafting
 *    mat (comic speech bubbles for live requests, perforated cardstock tickets for tasks/incidents,
 *    split reconciliation slips for sync conflicts, squared hardware alert cards for workers).
 * 2. `No action needed` (conditional) — flat penciled dashed blueprint note for passive ongoing waits.
 * 3. `Optional cleanup` (conditional) — recessed archival slip for dead/stale live requests.
 */
export function renderOverviewNeedsSection(input: {
  readonly tasks: readonly TaskOverviewItem[]
  readonly liveRequests: readonly LiveRequestItem[]
  readonly incidents: readonly IncidentOverviewItem[]
  readonly parkedConflictsCount: number
  readonly conflicts: readonly ParkedConflictSummary[]
  readonly workers?: readonly WorkerStatusView[]
  readonly localHost?: string
  readonly nowMs: number
  readonly callbacks: OverviewNeedsCallbacks
}): HTMLElement {
  const { tasks, liveRequests, incidents, parkedConflictsCount, conflicts, workers, localHost, nowMs, callbacks } = input

  const { active: liveAttention, stale: staleLiveAttention } = partitionOverviewLiveRequests(liveRequests, nowMs)
  const humanHandoffs = tasks
    .filter((item) => effectiveStatusOf(item) === "blocked" && item.holdReasons.includes("human-handoff"))
    .sort(compareReadyForHost(localHost))
  const otherBlocked = tasks.filter(
    (item) => effectiveStatusOf(item) === "blocked" && !item.holdReasons.includes("human-handoff"),
  )
  const passiveBlocked = tasks.filter(isPassiveOngoingBlockedTask)
  const actionableBlocked = otherBlocked.filter((item) => !isPassiveOngoingBlockedTask(item))
  const activeIncidents = incidents.filter((inc) => inc.status !== "resolved")
  const alertingWorkers = partitionWorkers(workers).alerting

  const needsYouTotal =
    liveAttention.length +
    humanHandoffs.length +
    activeIncidents.length +
    parkedConflictsCount +
    actionableBlocked.length +
    alertingWorkers.length

  const stack = el("div", "overview-needs-stack")
  stack.dataset.overviewSection = "needs-you"

  const needsGroup = el("section", "overview-column-group")
  needsGroup.setAttribute("aria-label", "Items needing your action")
  needsGroup.appendChild(
    makeOverviewSectionHead({
      title: "Needs your action",
      ...(needsYouTotal > 0 ? { count: needsYouTotal, countTone: "bad" } : {}),
    }),
  )

  if (needsYouTotal === 0) {
    const calm = el("div", "lc-rat-calm overview-calm-note")
    const lead = el("span", "chip-row")
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.tone = "good"
    lead.appendChild(dot)
    lead.appendChild(el("strong", "", "All clear right now"))
    calm.appendChild(lead)
    const calmDetail =
      passiveBlocked.length > 0 && staleLiveAttention.length > 0
        ? "Nothing for you to do · passive waiting & stale folded below"
        : passiveBlocked.length > 0
          ? `Nothing for you to do · ${passiveBlocked.length} waiting on ongoing work below`
          : staleLiveAttention.length > 0
            ? `${staleLiveAttention.length} stale folded below`
            : "Nothing waiting on you"
    calm.appendChild(el("span", "lc-small-print", calmDetail))
    needsGroup.appendChild(calm)
  } else {
    const body = el("div", "overview-card-stack")
    const list = el("div", "overview-card-stack")
    const rows: HTMLElement[] = []

    for (const req of liveAttention.slice(0, MAX_OVERVIEW_LIVE_ATTENTION)) {
      rows.push(renderLiveSpeechNeedCard(req, nowMs, callbacks, rows.length === 0))
    }

    for (const task of humanHandoffs.slice(0, MAX_OVERVIEW_HUMAN_HANDOFFS)) {
      rows.push(renderHumanTaskNeedCard(task, nowMs, callbacks, rows.length === 0))
    }

    for (const worker of alertingWorkers) {
      rows.push(renderWorkerAlertNeedRow(worker, nowMs, { onSelectTask: callbacks.onSelectTask }, rows.length === 0))
    }

    for (const inc of activeIncidents.slice(0, MAX_OVERVIEW_INCIDENTS)) {
      rows.push(renderIncidentNeedRow(inc, nowMs, callbacks, rows.length === 0))
    }

    if (conflicts.length > 0 && callbacks.onResolveConflict) {
      for (const conflict of conflicts.slice(0, MAX_OVERVIEW_CONFLICTS)) {
        rows.push(renderConflictNeedRow(conflict, nowMs, callbacks, rows.length === 0))
      }
    } else if (parkedConflictsCount > 0) {
      const isPrimaryRow = rows.length === 0
      const card = el("article", "lc-rat-conflict")
      card.dataset.attentionKind = "conflict"
      const top = el("div", "lc-rat-conflict-top")
      top.appendChild(
        el(
          "div",
          "lc-rat-ticket-title overview-item-title",
          `${parkedConflictsCount} parked offline sync conflict${parkedConflictsCount === 1 ? "" : "s"}`,
        ),
      )
      const backendBtn = el(
        "button",
        `lc-button lc-button-small${isPrimaryRow ? " lc-button-accent" : ""}`,
        "Resolve in Backend",
      )
      backendBtn.type = "button"
      backendBtn.addEventListener("click", callbacks.onOpenBackend)
      top.appendChild(backendBtn)
      card.appendChild(top)
      rows.push(card)
    }

    for (const task of actionableBlocked.slice(0, MAX_OVERVIEW_BLOCKED)) {
      rows.push(renderBlockedTaskNeedRow(task, nowMs, callbacks, rows.length === 0))
    }

    attachNeedsCategoryFilter({
      body,
      list,
      rows,
      totalNeeds: needsYouTotal,
      categories: [
        { key: "live", label: "Requests", icon: "live", count: liveAttention.length, tone: "bad" },
        { key: "human-handoff", label: "Human tasks", icon: "human", count: humanHandoffs.length, tone: "bad" },
        { key: "worker", label: "Workers", icon: "workers", count: alertingWorkers.length, tone: "bad" },
        { key: "incident", label: "Incidents", icon: "incident", count: activeIncidents.length, tone: "bad" },
        { key: "conflict", label: "Conflicts", icon: "conflict", count: parkedConflictsCount, tone: "warn" },
        { key: "blocked", label: "Blocked tasks", icon: "blocked", count: actionableBlocked.length, tone: "warn" },
      ],
    })

    const overflowLinks = el("div", "chip-row overview-overflow-row")
    if (liveAttention.length > MAX_OVERVIEW_LIVE_ATTENTION) {
      const btn = el("button", "lc-text-button", `View all ${liveAttention.length} waiting requests →`)
      btn.type = "button"
      btn.addEventListener("click", callbacks.onOpenLiveAttention)
      overflowLinks.appendChild(btn)
    }
    if (humanHandoffs.length > MAX_OVERVIEW_HUMAN_HANDOFFS) {
      const btn = el("button", "lc-text-button", `View all ${humanHandoffs.length} human tasks →`)
      btn.type = "button"
      btn.addEventListener("click", () => callbacks.onOpenTasksFilter("human"))
      overflowLinks.appendChild(btn)
    }
    if (parkedConflictsCount > MAX_OVERVIEW_CONFLICTS) {
      const btn = el("button", "lc-text-button", `All ${parkedConflictsCount} conflicts in Backend →`)
      btn.type = "button"
      btn.addEventListener("click", callbacks.onOpenBackend)
      overflowLinks.appendChild(btn)
    }
    if (overflowLinks.childElementCount > 0) body.appendChild(overflowLinks)

    needsGroup.appendChild(body)
  }
  stack.appendChild(needsGroup)

  if (passiveBlocked.length > 0) {
    const passiveGroup = el("section", "overview-column-group")
    passiveGroup.setAttribute("aria-label", "No action needed")
    passiveGroup.appendChild(makeOverviewSectionHead({ title: "No action needed" }))
    passiveGroup.appendChild(renderPassiveWaitingFold(passiveBlocked, nowMs, callbacks))
    stack.appendChild(passiveGroup)
  }

  if (staleLiveAttention.length > 0) {
    const staleGroup = el("section", "overview-column-group")
    staleGroup.setAttribute("aria-label", "Optional cleanup")
    staleGroup.appendChild(makeOverviewSectionHead({ title: "Optional cleanup" }))
    staleGroup.appendChild(renderStaleRequestsFold({ staleRequests: staleLiveAttention, nowMs, callbacks }))
    stack.appendChild(staleGroup)
  }

  return stack
}
