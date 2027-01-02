import { el } from "./element.js"
import { effectiveStatusOf } from "./filters.js"
import type { LiveSessionGroup } from "./render-request-ticket.js"
import { makeStructureIcon } from "./structure-icons.js"
import { makeTaskStateIcon } from "./task-state-icons.js"
import type { TaskOverviewItem, WorkerStatusView } from "./types.js"

const TASKYBARA_ID_PATTERN = /(?:^|[-_\s])taskybara(?:$|[-_\s])/i

/** Canonical visual state driving left stripe, fitting icon, contour, elevation, and card actions. */
export type TaskVisualState =
  | "needs-human"
  | "blocked"
  | "vetoed"
  | "ongoing"
  | "stale-lease"
  | "open"
  | "waiting"
  | "backlog"
  | "resolved"
  | "declined"
  | "dropped"
  | "superseded"

export type CardLaunchActionMode = "hand-back" | "reclaim" | "launch" | "none"

export interface TaskStubAction {
  readonly label: string
  readonly action: string
}

export interface OngoingExecutionLookup {
  readonly localHost?: string
  readonly workers?: readonly WorkerStatusView[]
  readonly liveSessions?: readonly LiveSessionGroup[]
  readonly onOpenSession?: (sessionId: string) => void
}

export interface OngoingExecutionInfo {
  readonly host?: string
  readonly model?: string
  readonly isTaskybara: boolean
  readonly worker?: WorkerStatusView
  readonly liveSessionId?: string
}

/** Derive one mutually exclusive visual state from canonical `effectiveStatus`, holds, lease, and terminal status. */
export function deriveTaskVisualState(task: TaskOverviewItem): TaskVisualState {
  const effective = effectiveStatusOf(task)
  if (effective === "closed") {
    if (task.status === "declined") return "declined"
    if (task.status === "dropped") return "dropped"
    if (task.status === "superseded") return "superseded"
    return "resolved"
  }
  if (effective === "blocked") {
    if (task.veto) return "vetoed"
    if (task.holdReasons.includes("human-handoff")) return "needs-human"
    return "blocked"
  }
  if (effective === "ongoing") {
    return task.leaseExpired ? "stale-lease" : "ongoing"
  }
  if (effective === "open") return "open"
  if (effective === "waiting") return "waiting"
  return "backlog"
}

/** Plain-language label paired with every visual state so color is never the sole cue. */
export function labelForTaskVisualState(state: TaskVisualState): string {
  switch (state) {
    case "needs-human":
      return "Needs human"
    case "blocked":
      return "Blocked"
    case "vetoed":
      return "Vetoed"
    case "ongoing":
      return "Ongoing"
    case "stale-lease":
      return "Lease expired"
    case "open":
      return "Open"
    case "waiting":
      return "Waiting"
    case "backlog":
      return "Backlog"
    case "resolved":
      return "Resolved"
    case "declined":
      return "Declined"
    case "dropped":
      return "Dropped"
    case "superseded":
      return "Superseded"
  }
}

/** Canonical `.lc-dot` tone matching each visual state. */
export function dotToneForTaskVisualState(state: TaskVisualState): string | undefined {
  switch (state) {
    case "needs-human":
    case "blocked":
    case "vetoed":
      return "bad"
    case "ongoing":
      return "accent"
    case "stale-lease":
      return "warn"
    case "open":
      return "open"
    case "backlog":
      return "other"
    case "resolved":
      return "good"
    case "waiting":
    case "declined":
    case "dropped":
    case "superseded":
      return undefined
  }
}

/** Build the compact inline state pill (`.lc-rat-ticket-state`) pairing each state's fitting SVG icon and label. */
export function makeTaskStatePill(state: TaskVisualState): HTMLSpanElement {
  const pill = el("span", "lc-rat-ticket-state")
  pill.appendChild(makeTaskStateIcon(state))
  pill.appendChild(el("span", "", labelForTaskVisualState(state)))
  return pill
}

/** Build the compact `taskybara` runner badge shown on ongoing tasks executed by a taskybara worker. */
export function makeTaskybaraRunnerBadge(): HTMLSpanElement {
  const badge = el("span", "lc-rat-ticket-runner")
  badge.dataset.runner = "taskybara"
  badge.appendChild(makeStructureIcon("workers"))
  badge.appendChild(el("span", "", "taskybara"))
  return badge
}

/**
 * Resolve ongoing execution provenance — running machine (`host`), `model`, whether the task is
 * executed by `taskybara`, and any correlated local live session id.
 */
export function resolveOngoingExecution(
  task: TaskOverviewItem,
  lookup: OngoingExecutionLookup = {},
): OngoingExecutionInfo {
  const matchedWorker = lookup.workers?.find((w) => w.activeTaskId === task.id || w.activeTaskId === task.shortId)
  const matchedSession = lookup.liveSessions?.find(
    (ses) =>
      (task.claim?.sessionId && ses.session === task.claim.sessionId) ||
      ses.requests.some((req) => req.taskId === task.id),
  )
  const workerModel = matchedWorker?.attributes?.find((a) => a.label.trim().toLowerCase() === "model")?.value?.trim()
  const model = workerModel || task.batch?.model?.trim() || undefined
  const host =
    matchedWorker?.host?.trim() ||
    task.delivery?.host?.trim() ||
    task.handoff?.host?.trim() ||
    (matchedSession ? lookup.localHost?.trim() : undefined) ||
    undefined

  const sessionId = task.claim?.sessionId?.trim() ?? ""
  const workerIsTaskybara = Boolean(
    matchedWorker &&
      (TASKYBARA_ID_PATTERN.test(matchedWorker.id) || TASKYBARA_ID_PATTERN.test(matchedWorker.label)),
  )
  const isTaskybara =
    TASKYBARA_ID_PATTERN.test(sessionId) ||
    workerIsTaskybara ||
    (effectiveStatusOf(task) === "ongoing" && Boolean(task.batch) && !matchedSession)

  return {
    ...(host ? { host } : {}),
    ...(model ? { model } : {}),
    isTaskybara,
    ...(matchedWorker ? { worker: matchedWorker } : {}),
    ...(matchedSession ? { liveSessionId: matchedSession.session } : {}),
  }
}

/** Choose the drawer-opening primary stub button that fits a task's current state. */
export function stubActionForTask(task: TaskOverviewItem): TaskStubAction {
  const state = deriveTaskVisualState(task)
  if (state === "needs-human") return { label: "Review task…", action: "human-respond" }
  if (state === "vetoed") return { label: "Inspect veto", action: "blocked-veto" }
  if (state === "blocked") {
    const isDirectManualUnblock =
      !task.veto && task.holdReasons.includes("manual-block") && task.unresolvedBlockersCount === 0
    if (isDirectManualUnblock) return { label: "Unblock…", action: "blocked-unblock" }
    if (task.unresolvedBlockersCount > 0) return { label: "View blockers", action: "blocked-details" }
    return { label: "Details", action: "blocked-details" }
  }
  return { label: "Details", action: "ticket-details" }
}

/** Determine whether a task card/table row exposes inline Launch, Reclaim, Hand back, or no launch control. */
export function cardLaunchActionModeForTask(task: TaskOverviewItem): CardLaunchActionMode {
  const state = deriveTaskVisualState(task)
  if (state === "needs-human") return "hand-back"
  if (state === "stale-lease") return "reclaim"
  if (state === "open") return "launch"
  return "none"
}
