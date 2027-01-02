import { el, formatRelativeTime, truncateText } from "./element.js"
import { appendNoReplyDefaultChip, appendRequestStaleSignalChips } from "./triage-badges.js"
import type { ExternalOngoingTask } from "./live-task-relation.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import {
  formatLocalLiveBadge,
  phaseLabel,
  primarySessionAction,
  type LiveRequestItem,
  type LiveSessionGroup,
} from "./render-request-ticket.js"
import { makeStructureIcon } from "./structure-icons.js"
import type { TaskOverviewItem } from "./types.js"

/**
 * Render active or stale IDE sessions as rounded `lc-rat-activity[data-kind="session"]` cards
 * matching Overview — single click opens the Session/Request Drawer (zero nested accordions).
 */
export function renderSessionRowList(
  sessions: readonly LiveSessionGroup[],
  nowMs: number,
  tasksBySession: ReadonlyMap<string, readonly TaskOverviewItem[]>,
  callbacks: {
    readonly onSelectRequest: (req: LiveRequestItem) => void
    readonly onLoadSession: (sessionId: string, highlightRequestId?: string) => void
    readonly onFocusSession?: (sessionId: string, ide?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
  },
): HTMLDivElement {
  const stack = el("div", "overview-card-stack is-tight")
  for (const ses of sessions) {
    const leadReq = ses.requests[0]
    const claimedTasks = tasksBySession.get(ses.session) ?? []
    const card = el("article", "lc-rat-activity")
    card.dataset.kind = "session"
    card.dataset.sessionId = ses.session

    const body = el("div", "lc-rat-activity-body")
    if (leadReq) {
      const titleBtn = el("button", "lc-rat-ticket-title live-session-row-title", leadReq.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectRequest(leadReq))
      body.appendChild(titleBtn)
    }

    const meta = el("div", "lc-rat-activity-meta")
    meta.appendChild(makeStructureIcon("speech"))
    const liveBadge = formatLocalLiveBadge(ses.localControl)
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    const dotTone =
      leadReq?.needsAttention
        ? "bad"
        : ses.localControl?.status === "busy"
          ? "warn"
          : ses.localControl?.running
            ? "good"
            : undefined
    if (dotTone) dot.dataset.tone = dotTone
    meta.appendChild(dot)

    const metaParts = [
      ses.ide ?? "session",
      liveBadge?.label ?? (leadReq ? phaseLabel(leadReq.phase) : undefined),
      ses.repoName,
      ses.requests.length > 1 ? `${ses.requests.length} req` : undefined,
      formatRelativeTime(ses.updatedAt, nowMs),
    ].filter((p): p is string => Boolean(p))
    meta.appendChild(el("span", "", metaParts.join(" · ")))

    const shownTaskIds = new Set<string>()
    for (const task of claimedTasks.slice(0, 2)) {
      shownTaskIds.add(task.id)
      const taskBtn = el(
        "button",
        "lc-text-button lc-mono overview-linked-task-btn",
        `${task.shortId} ${truncateText(task.title, 34)}`,
      )
      taskBtn.type = "button"
      taskBtn.title = `Claimed ongoing task: ${task.shortId} · ${task.project} · ${task.title}`
      taskBtn.dataset.linkedTaskId = task.id
      taskBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      meta.appendChild(el("span", "", "·"))
      meta.appendChild(taskBtn)
    }
    if (claimedTasks.length > 2) {
      meta.appendChild(el("span", "", `+${claimedTasks.length - 2} tasks`))
    }
    if (leadReq?.taskId && leadReq.taskShortId && !shownTaskIds.has(leadReq.taskId)) {
      const taskBtn = el("button", "lc-text-button lc-mono", leadReq.taskShortId)
      taskBtn.type = "button"
      taskBtn.addEventListener("click", () => callbacks.onSelectTask(leadReq.taskId!))
      meta.appendChild(el("span", "", "·"))
      meta.appendChild(taskBtn)
    }

    const armedDefault = ses.requests.find((r) => r.noReplyDefault)?.noReplyDefault
    appendNoReplyDefaultChip(meta, armedDefault)
    appendRequestStaleSignalChips(meta, ses.staleSignals)
    body.appendChild(meta)
    card.appendChild(body)

    const actions = el("div", "lc-rat-activity-actions")
    const primaryAction = primarySessionAction(ses.ide, ses.localControl)
    if (primaryAction?.kind === "focus" && callbacks.onFocusSession) {
      const focusBtn = el("button", "lc-button lc-button-small", primaryAction.label)
      focusBtn.type = "button"
      focusBtn.dataset.action = "live-focus-session"
      focusBtn.addEventListener("click", () => callbacks.onFocusSession?.(ses.session, ses.ide))
      actions.appendChild(focusBtn)
    } else if (primaryAction?.kind === "resume" && callbacks.onResumeSession && ses.ide) {
      const resumeBtn = el("button", "lc-button lc-button-small", primaryAction.label)
      resumeBtn.type = "button"
      resumeBtn.addEventListener("click", () => callbacks.onResumeSession?.(ses.session, ses.ide))
      actions.appendChild(resumeBtn)
    }
    const timelineBtn = el("button", "lc-button lc-button-small", "Timeline")
    timelineBtn.type = "button"
    timelineBtn.addEventListener("click", () => callbacks.onLoadSession(ses.session, leadReq?.id))
    actions.appendChild(timelineBtn)
    card.appendChild(actions)

    stack.appendChild(card)
  }
  return stack
}

/**
 * Render ongoing tasks running via external workers or non-local claims as squared
 * `lc-rat-activity[data-kind="worker"]` hardware plates matching Overview (`SRQ-RAT-231`).
 */
export function renderExternalOngoingList(
  entries: readonly ExternalOngoingTask[],
  nowMs: number,
  onSelectTask: (taskId: string) => void,
): HTMLDivElement {
  const stack = el("div", "overview-card-stack is-tight")
  for (const ext of entries) {
    const { task } = ext
    const card = el("article", "lc-rat-activity")
    card.dataset.kind = "worker"
    card.dataset.externalOngoingKind = ext.kind
    card.dataset.taskId = task.id
    const isDegraded = Boolean(ext.worker?.stale || ext.worker?.state === "degraded")
    if (isDegraded) card.dataset.tone = "bad"

    const body = el("div", "lc-rat-activity-body")
    const titleBtn = el("button", "lc-rat-ticket-title live-session-row-title", task.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => onSelectTask(task.id))
    body.appendChild(titleBtn)

    const meta = el("div", "lc-rat-activity-meta")
    meta.appendChild(makeStructureIcon("workers"))
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    const dotTone = isDegraded ? "bad" : ext.kind === "expired-lease" ? "warn" : ext.worker?.state === "running" ? "good" : undefined
    if (dotTone) dot.dataset.tone = dotTone
    meta.appendChild(dot)
    meta.appendChild(
      el("span", "", [ext.label, task.shortId, task.project, formatRelativeTime(task.updatedAt, nowMs)].filter(Boolean).join(" · ")),
    )
    body.appendChild(meta)
    body.appendChild(el("p", "lc-small-print overview-snippet", ext.detail))

    const extLinks = renderTaskLinkChipsRow(task.links, {
      maxInline: 2,
      stopPropagation: true,
      onShowMore: () => onSelectTask(task.id),
    })
    if (extLinks) body.appendChild(extLinks)
    card.appendChild(body)

    const actions = el("div", "lc-rat-activity-actions")
    const openBtn = el("button", "lc-button lc-button-small", "Open task")
    openBtn.type = "button"
    openBtn.addEventListener("click", () => onSelectTask(task.id))
    actions.appendChild(openBtn)
    card.appendChild(actions)
    stack.appendChild(card)
  }
  return stack
}
