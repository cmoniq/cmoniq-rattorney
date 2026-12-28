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
}

export interface LiveRequestsCounts {
  readonly sessions: number
  readonly total: number
  readonly needsAttention: number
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

function telemetryClassForPhase(phase: LiveRequestPhase): string {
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

function phaseLabel(phase: LiveRequestPhase): string {
  return phase === "judgement-needed" ? "judgement" : phase
}

function phaseStepIndex(phase: LiveRequestPhase): number {
  switch (phase) {
    case "reading":
      return 0
    case "working":
      return 1
    case "question":
    case "blocked":
    case "unvalidated":
      return 2
    case "judgement-needed":
    case "validated":
      return 3
  }
}

function renderMiniLifecycleTrack(phase: LiveRequestPhase): HTMLElement {
  const track = el("div", "chip-row")
  track.setAttribute("aria-label", `Lifecycle stage: ${phase}`)
  const activeIdx = phaseStepIndex(phase)
  const steps = ["Read", "Work", phase === "question" ? "Question" : phase === "blocked" ? "Blocked" : "Gate", "Validated"]
  for (let i = 0; i < steps.length; i += 1) {
    const tone =
      i < activeIdx
        ? "good"
        : i === activeIdx
          ? phase === "question" || phase === "blocked" || phase === "unvalidated"
            ? "bad"
            : "warn"
          : "other"
    track.appendChild(makeMetaChip(steps[i]!, tone))
  }
  return track
}

/** Render one in-flight request using the canonical multi-ply cardstock ticket (`lc-card-ticket`). */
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
    req.needsAttention ? "is-attention" : "",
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
  const compactId = req.id.length > 26 ? `${req.id.slice(-14)}` : req.id
  const idEl = el("span", "lc-mono", compactId)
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
  body.appendChild(renderMiniLifecycleTrack(req.phase))

  const chips = el("div", "chip-row")
  if (callbacks.showSessionActions !== false) {
    const sessionBtn = el("button", "lc-button lc-button-small", "Load session")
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
  if (req.branch) chips.appendChild(makeMetaChip(req.branch, undefined, "Branch"))
  if (req.pathsCount > 0) {
    chips.appendChild(makeMetaChip(`${req.pathsCount} file${req.pathsCount === 1 ? "" : "s"}`, "accent", "Touched"))
  }
  if (req.continues) chips.appendChild(makeMetaChip("continued", "other"))
  for (const ref of req.requirements) {
    for (const id of ref.srqs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    for (const id of ref.ucs ?? []) chips.appendChild(makeRequirementBadge(cockpits, ref.project, "uc", id))
  }
  for (const tag of req.tags.slice(0, 4)) {
    chips.appendChild(makeMetaChip(tag, undefined, "Tag"))
  }
  if (req.tags.length > 4) {
    chips.appendChild(makeMetaChip(`+${req.tags.length - 4}`, "other"))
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
