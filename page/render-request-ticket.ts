import { makeRequirementBadge } from "./cockpit-urls.js"
import {
  el,
  formatRelativeTime,
  formatTimestamp,
  makeMetaChip,
  makeReviewPill,
  makeTelemetryTag,
  truncateText,
} from "./element.js"
import type { RequirementRefs, SiblingCockpits } from "./types.js"

export type LiveRequestPhase =
  | "reading"
  | "working"
  | "question"
  | "blocked"
  | "unvalidated"
  | "judgement-needed"
  | "validated"

export type LiveRequestFilterMode = "all" | "attention" | LiveRequestPhase

/** Per-session local workstation live control capabilities returned by `ide-adapter` (`SRQ-RAT-216`). */
export interface LocalSessionControlSummary {
  readonly running: boolean
  readonly mode?: "interactive" | "background" | "daemon" | "gui" | "thread"
  readonly status?: "busy" | "idle"
  readonly canFocus: boolean
  readonly focusKind?: "window" | "attach" | "daemon-attach"
  readonly windowTitle?: string
  readonly sharedTerminalWindow?: boolean
  readonly canMessage: boolean
  readonly messageKind?: "opencode-run" | "codex-queue"
  readonly unsupportedMessageReason?: string
}

/** Concise local running badge for a live session (returns undefined when not running locally). */
export function formatLocalLiveBadge(
  ctrl: LocalSessionControlSummary | undefined,
): { readonly label: string; readonly tone: "good" | "accent" | "warn" } | undefined {
  if (!ctrl?.running) return undefined
  if (ctrl.mode === "background") return { label: "Background", tone: "accent" }
  if (ctrl.status === "busy") return { label: "Live · busy", tone: "warn" }
  if (ctrl.status === "idle") return { label: "Live · idle", tone: "good" }
  return { label: "Live local", tone: "good" }
}

/** Choose the safest primary open/focus/resume action label for a session based on its local control capabilities. */
export function primarySessionAction(
  ide: string | undefined,
  ctrl: LocalSessionControlSummary | undefined,
  compact = false,
): { readonly kind: "focus" | "resume"; readonly label: string } | undefined {
  if (ctrl?.canFocus) {
    if (ctrl.focusKind === "window") return { kind: "focus", label: compact ? "Focus" : "Focus window" }
    if (ctrl.focusKind === "attach") return { kind: "focus", label: compact ? "Attach" : "Attach session" }
    if (ctrl.focusKind === "daemon-attach") return { kind: "focus", label: compact ? "Attach" : "Attach OpenCode" }
  }
  if (ctrl?.running && ide === "claude-code") return undefined
  if (ide) return { kind: "resume", label: compact ? "Resume" : `Resume in ${ide}` }
  return undefined
}

export interface LiveRequestHold {
  readonly operation: string
  readonly state: "open" | "lifted"
  readonly createdAt: string
  readonly answer?: string
  readonly liftedAt?: string
}

export interface LiveRequestTriageSummary {
  readonly processState: "running-busy" | "running-idle" | "not-running" | "unknown"
  readonly worktree: {
    readonly state: "present-clean" | "present-dirty" | "landed" | "missing" | "unknown"
    readonly path?: string
    readonly commitsAhead?: number
  }
  readonly linkedTask?: {
    readonly id: string
    readonly shortId: string
    readonly status: string
    readonly effectiveStatus: string
    readonly resolution?: string
    readonly closedAt?: string
    readonly claimedByOtherSession: boolean
    readonly handoffAt?: string
    readonly handoffTo?: "agent" | "human"
  }
  readonly lastActivityAt: string
  readonly idleMs: number
  readonly continuedByCount: number
}

export interface LiveRequestItem {
  readonly id: string
  readonly messageId: string
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly title: string
  readonly requestedAction?: string
  readonly expectedResult?: string
  readonly higherGoal?: string
  readonly promptPreview: string
  readonly phase: LiveRequestPhase
  readonly messageState: string
  readonly needsAttention: boolean
  readonly awaitingQuestions: readonly string[]
  readonly blockedPaths?: readonly string[]
  readonly holds?: readonly LiveRequestHold[]
  readonly ambiguity?: { readonly text: string; readonly verdict: "blocking" | "unimportant" }
  readonly validation?: { readonly verdict: "completed" | "judgement needed"; readonly evidence?: string }
  readonly taskId?: string
  readonly taskShortId?: string
  readonly incidentId?: string
  readonly tags: readonly string[]
  readonly continues?: string
  readonly requirements: readonly RequirementRefs[]
  readonly pathsCount: number
  readonly paths: readonly string[]
  readonly receivedAt: string
  readonly updatedAt: string
  readonly localControl?: LocalSessionControlSummary
  readonly staleSignals?: readonly string[]
  readonly triage?: LiveRequestTriageSummary
  readonly noReplyDefault?: {
    readonly kind: "accepted" | "superseded"
    readonly reason: string
    readonly onSessionEnd: boolean
    readonly afterHours?: number
    readonly armedAt: string
  }
}

export interface LiveSessionGroup {
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly messageId: string
  readonly messageState: string
  readonly promptPreview: string
  readonly pathsCount: number
  readonly paths: readonly string[]
  readonly updatedAt: string
  readonly receivedAt: string
  readonly needsAttentionCount: number
  readonly workingCount: number
  readonly requests: readonly LiveRequestItem[]
  readonly localControl?: LocalSessionControlSummary
  readonly staleSignals?: readonly string[]
}

export interface LiveRequestsCounts {
  readonly sessions: number
  readonly total: number
  readonly needsAttention: number
  readonly staleNeedsAttention?: number
  readonly byPhase: Readonly<Record<LiveRequestPhase, number>>
}

export interface LiveRequestsResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly digest: string
  readonly counts: LiveRequestsCounts
  readonly sessions: readonly LiveSessionGroup[]
  readonly requests: readonly LiveRequestItem[]
}

export type LiveStreamStatus = "connecting" | "live" | "polling" | "paused" | "error"

/** Format a canonical request ID cleanly (`2026-12-30T09-41-09-540Z_r1` -> `#r1`) without leading hyphens. */
export function formatCompactRequestId(id: string): string {
  const reqMatch = /_(r\d+)$/.exec(id)
  if (reqMatch) return `#${reqMatch[1]}`
  if (id.endsWith("_reading")) return "reading"
  const cleaned = id.replace(/^-+/, "")
  return cleaned.length > 16 ? cleaned.slice(0, 14) + "…" : cleaned
}

/** Return a short, non-redundant branch label (omitting `session/<uuid>` when identical to session ID). */
export function formatConciseBranch(branch: string | undefined, sessionId: string): string | undefined {
  if (!branch) return undefined
  if (branch === `session/${sessionId}`) return undefined
  if (branch.startsWith("session/") && branch.length > 22) {
    return `session/${branch.slice("session/".length, "session/".length + 8)}…`
  }
  return branch
}

export function telemetryClassForPhase(phase: LiveRequestPhase): string {
  switch (phase) {
    case "validated":
      return "st-aligned"
    case "question":
    case "blocked":
    case "unvalidated":
      return "st-drifted"
    case "working":
    case "judgement-needed":
      return "st-stale"
    case "reading":
      return "st-unimplemented"
  }
}

export function phaseLabel(phase: LiveRequestPhase): string {
  switch (phase) {
    case "judgement-needed":
      return "Judgement"
    case "question":
      return "Question"
    case "blocked":
      return "Blocked"
    case "unvalidated":
      return "Unvalidated"
    case "working":
      return "Working"
    case "reading":
      return "Reading"
    case "validated":
      return "Validated"
  }
}

function kindForPhase(phase: LiveRequestPhase): string {
  switch (phase) {
    case "question":
    case "blocked":
    case "unvalidated":
      return "vis"
    case "working":
    case "judgement-needed":
      return "srq"
    case "reading":
      return "uc"
    case "validated":
      return "impl"
  }
}

/** Render one in-flight request ticket (clean ID, zero misleading 4-pill lifecycle track). */
export function renderLiveRequestTicket(
  req: LiveRequestItem,
  nowMs: number,
  cockpits: SiblingCockpits,
  callbacks: {
    readonly onSelectRequest: (req: LiveRequestItem) => void
    readonly onLoadSession: (sessionId: string, highlightRequestId?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
    readonly showSessionActions?: boolean
  },
): HTMLElement {
  const classes = [
    "lc-card-ticket",
    "ticket-item",
    req.needsAttention ? "is-attention lc-attn-primary" : "lc-attn-option",
    req.phase === "working" ? "is-active" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const ticket = el("article", classes)
  ticket.dataset.kind = kindForPhase(req.phase)
  ticket.dataset.requestId = req.id
  ticket.tabIndex = 0
  ticket.setAttribute("role", "button")
  ticket.setAttribute("aria-label", `${req.title} (${req.phase})`)

  ticket.appendChild(el("div", "lc-card-stripe"))

  const body = el("div", "lc-card-body")
  const meta = el("div", "lc-card-meta")
  const idEl = el("span", "lc-mono", formatCompactRequestId(req.id))
  idEl.title = req.id
  meta.appendChild(idEl)

  if (req.ide) {
    const ideBadge = el("span", "lc-kind-badge is-quiet", req.ide)
    ideBadge.dataset.kind = "system"
    meta.appendChild(ideBadge)
  }

  const stamp = el("time", "ticket-time", `Updated ${formatRelativeTime(req.updatedAt, nowMs)}`)
  stamp.dateTime = req.updatedAt
  stamp.title = `Started ${formatTimestamp(req.receivedAt)} · Updated ${formatTimestamp(req.updatedAt)}`
  meta.appendChild(stamp)
  body.appendChild(meta)

  body.appendChild(el("div", "lc-card-prose ticket-title", req.title))

  const chips = el("div", "chip-row")
  if (callbacks.showSessionActions !== false) {
    const sessionBtn = el("button", "lc-button lc-button-small", "Timeline")
    sessionBtn.type = "button"
    sessionBtn.setAttribute("aria-label", `Load full session ${req.session}`)
    sessionBtn.addEventListener("click", (event) => {
      event.stopPropagation()
      callbacks.onLoadSession(req.session, req.id)
    })
    chips.appendChild(sessionBtn)
    if (callbacks.onResumeSession && req.ide) {
      const resumeBtn = el("button", "lc-button lc-button-small", `Resume in ${req.ide}`)
      resumeBtn.type = "button"
      resumeBtn.setAttribute("aria-label", `Resume session ${req.session} in ${req.ide}`)
      resumeBtn.addEventListener("click", (event) => {
        event.stopPropagation()
        callbacks.onResumeSession?.(req.session, req.ide)
      })
      chips.appendChild(resumeBtn)
    }
  }
  if (req.taskId && req.taskShortId) {
    const taskBtn = el("button", "lc-button lc-button-small", `Task ${req.taskShortId}`)
    taskBtn.type = "button"
    taskBtn.addEventListener("click", (event) => {
      event.stopPropagation()
      callbacks.onSelectTask(req.taskId!)
    })
    chips.appendChild(taskBtn)
  }
  const branchLabel = formatConciseBranch(req.branch, req.session)
  if (branchLabel) chips.appendChild(makeMetaChip(branchLabel, undefined, "Branch"))
  if (req.pathsCount > 0) {
    chips.appendChild(makeMetaChip(`${req.pathsCount} file${req.pathsCount === 1 ? "" : "s"}`, "accent", "Touched"))
  }
  for (const ref of req.requirements) {
    for (const id of ref.srqs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    for (const id of ref.ucs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "uc", id))
  }
  for (const tag of req.tags.slice(0, 3)) {
    chips.appendChild(makeMetaChip(tag, undefined, "Tag"))
  }
  if (chips.childElementCount > 0) body.appendChild(chips)

  if (req.awaitingQuestions.length > 0) {
    body.appendChild(
      el("p", "lc-small-print ticket-note", `Question: ${truncateText(req.awaitingQuestions[0]!, 140)}`),
    )
  } else if (req.ambiguity) {
    body.appendChild(
      el("p", "lc-small-print ticket-note", `Ambiguity (${req.ambiguity.verdict}): ${truncateText(req.ambiguity.text, 130)}`),
    )
  } else if (req.requestedAction && req.requestedAction !== req.title) {
    body.appendChild(el("p", "lc-small-print ticket-note", truncateText(req.requestedAction, 130)))
  }

  ticket.appendChild(body)

  const stub = el("div", "lc-card-stub")
  const topNotch = el("span", "lc-stub-notch top")
  topNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(topNotch)

  const openBtn = el("button", "lc-button lc-button-small ticket-open-btn", "Details")
  openBtn.type = "button"
  openBtn.setAttribute("aria-label", `Inspect request ${req.title}`)
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    callbacks.onSelectRequest(req)
  })
  stub.appendChild(openBtn)

  stub.appendChild(makeTelemetryTag(phaseLabel(req.phase), telemetryClassForPhase(req.phase)))
  stub.appendChild(
    makeReviewPill(
      "Age",
      formatRelativeTime(req.receivedAt, nowMs).replace(/ ago$/, ""),
      req.needsAttention ? "bad" : "quiet",
    ),
  )
  if (req.pathsCount > 0) {
    stub.appendChild(makeReviewPill("Files", String(req.pathsCount), "good"))
  } else if (req.awaitingQuestions.length > 0) {
    stub.appendChild(makeReviewPill("Ask", `${req.awaitingQuestions.length} Q`, "bad"))
  }

  const botNotch = el("span", "lc-stub-notch bot")
  botNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(botNotch)
  ticket.appendChild(stub)

  ticket.addEventListener("click", () => callbacks.onSelectRequest(req))
  ticket.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      callbacks.onSelectRequest(req)
    }
  })

  return ticket
}
