import { el, formatRelativeTime, makeMetaChip, makeTelemetryTag, truncateText } from "./element.js"
import { appendNoReplyDefaultChip, appendRequestStaleSignalChips } from "./triage-badges.js"
import type { ExternalOngoingTask } from "./live-task-relation.js"
import { renderTaskLinkChipsRow } from "./render-links.js"
import { workerStateBadge } from "./render-workers-strip.js"
import {
  formatCompactRequestId,
  formatConciseBranch,
  formatLocalLiveBadge,
  phaseLabel,
  primarySessionAction,
  telemetryClassForPhase,
  type LiveRequestItem,
  type LiveSessionGroup,
} from "./render-request-ticket.js"
import type { TaskOverviewItem } from "./types.js"

/** Render flat active or stale session rows paired with their claimed ongoing tasks (`SRQ-RAT-212`, `SRQ-RAT-216`). */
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
): HTMLUListElement {
  const list = el("ul", "lc-row-list live-session-list")
  for (const ses of sessions) {
    const leadReq = ses.requests[0]
    const claimedTasks = tasksBySession.get(ses.session) ?? []
    const li = el("li", "live-session-row")
    li.dataset.sessionId = ses.session

    const main = el("div", "live-session-row-main")
    const meta = el("div", "chip-row")
    if (leadReq) {
      meta.appendChild(makeTelemetryTag(phaseLabel(leadReq.phase), telemetryClassForPhase(leadReq.phase)))
    }
    const liveBadge = formatLocalLiveBadge(ses.localControl)
    if (liveBadge) meta.appendChild(makeMetaChip(liveBadge.label, liveBadge.tone))
    const armedDefault = ses.requests.find((r) => r.noReplyDefault)?.noReplyDefault
    appendNoReplyDefaultChip(meta, armedDefault)
    appendRequestStaleSignalChips(meta, ses.staleSignals)
    if (ses.ide) meta.appendChild(makeMetaChip(ses.ide, "accent"))
    if (ses.repoName) meta.appendChild(makeMetaChip(ses.repoName))
    const branchLabel = formatConciseBranch(ses.branch, ses.session)
    if (branchLabel) meta.appendChild(makeMetaChip(branchLabel))
    if (claimedTasks.length > 0) {
      meta.appendChild(makeMetaChip(`${claimedTasks.length} task${claimedTasks.length === 1 ? "" : "s"}`, "good"))
    }
    const shortSession = ses.session.length > 10 ? ses.session.slice(0, 8) : ses.session
    const sesSpan = el("span", "lc-mono lc-small-print", shortSession)
    sesSpan.title = ses.session
    meta.appendChild(sesSpan)
    meta.appendChild(
      el(
        "span",
        "lc-small-print",
        `${ses.requests.length} req · ${ses.pathsCount} file${ses.pathsCount === 1 ? "" : "s"} · ${formatRelativeTime(ses.updatedAt, nowMs)}`,
      ),
    )
    main.appendChild(meta)

    if (leadReq) {
      const titleBtn = el("button", "lc-text-button live-session-row-title", leadReq.title)
      titleBtn.type = "button"
      titleBtn.addEventListener("click", () => callbacks.onSelectRequest(leadReq))
      main.appendChild(titleBtn)

      if (ses.requests.length > 1) {
        const extraReqs = el("div", "chip-row")
        for (const extra of ses.requests.slice(1, 4)) {
          const btn = el(
            "button",
            "lc-text-button lc-small-print",
            `${formatCompactRequestId(extra.id)} ${truncateText(extra.title, 48)}`,
          )
          btn.type = "button"
          btn.addEventListener("click", () => callbacks.onSelectRequest(extra))
          extraReqs.appendChild(btn)
        }
        main.appendChild(extraReqs)
      }
    }

    const shownTaskIds = new Set<string>()
    const taskRow = el("div", "chip-row live-linked-tasks")
    for (const task of claimedTasks.slice(0, 4)) {
      shownTaskIds.add(task.id)
      const taskBtn = el(
        "button",
        "lc-text-button lc-small-print overview-linked-task-btn",
        `${task.shortId} ${truncateText(task.title, 42)}`,
      )
      taskBtn.type = "button"
      taskBtn.title = `Claimed ongoing task: ${task.shortId} · ${task.project} · ${task.title}`
      taskBtn.dataset.linkedTaskId = task.id
      taskBtn.addEventListener("click", () => callbacks.onSelectTask(task.id))
      taskRow.appendChild(taskBtn)
    }
    if (claimedTasks.length > 4) {
      taskRow.appendChild(el("span", "lc-small-print", `+${claimedTasks.length - 4} more`))
    }
    if (leadReq?.taskId && leadReq.taskShortId && !shownTaskIds.has(leadReq.taskId)) {
      const taskBtn = el("button", "lc-text-button lc-mono lc-small-print", `Task ${leadReq.taskShortId}`)
      taskBtn.type = "button"
      taskBtn.addEventListener("click", () => callbacks.onSelectTask(leadReq.taskId!))
      taskRow.appendChild(taskBtn)
    }
    if (taskRow.childElementCount > 0) main.appendChild(taskRow)
    li.appendChild(main)

    const actions = el("div", "live-session-row-actions")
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
    li.appendChild(actions)

    list.appendChild(li)
  }
  return list
}

/** Render ongoing tasks running outside local IDE Live (e.g. autonomous supervisor or expired lease). */
export function renderExternalOngoingList(
  entries: readonly ExternalOngoingTask[],
  nowMs: number,
  onSelectTask: (taskId: string) => void,
): HTMLUListElement {
  const list = el("ul", "lc-row-list live-session-list")
  for (const ext of entries) {
    const { task } = ext
    const li = el("li", "live-session-row")
    li.dataset.externalOngoingKind = ext.kind
    li.dataset.taskId = task.id

    const main = el("div", "live-session-row-main")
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

    const titleBtn = el("button", "lc-text-button live-session-row-title", task.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => onSelectTask(task.id))
    main.appendChild(titleBtn)
    main.appendChild(el("p", "lc-small-print overview-snippet", ext.detail))
    const extLinks = renderTaskLinkChipsRow(task.links, {
      maxInline: 3,
      onShowMore: () => onSelectTask(task.id),
    })
    if (extLinks) main.appendChild(extLinks)
    li.appendChild(main)

    const actions = el("div", "live-session-row-actions")
    const openBtn = el("button", "lc-button lc-button-small", "Details")
    openBtn.type = "button"
    openBtn.addEventListener("click", () => onSelectTask(task.id))
    actions.appendChild(openBtn)
    li.appendChild(actions)
    list.appendChild(li)
  }
  return list
}
