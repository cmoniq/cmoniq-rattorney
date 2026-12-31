import { makeRequirementBadge, makeSessionBadge } from "./cockpit-urls.js"
import { el, formatRelativeTime, formatTimestamp, makeMetaChip, makeTelemetryTag } from "./element.js"
import { appendIncidentTriageSignalChips, appendNoReplyDefaultChip } from "./triage-badges.js"
import {
  renderLiveRequestHoldsSection,
  renderLiveRequestTriageSection,
} from "./render-decision-context.js"
import type { IncidentOverviewItem, IncidentSeverity, IncidentStatus } from "./render-incidents.js"
import type { MemoryOverviewItem } from "./render-memories.js"
import { formatCompactRequestId, formatConciseBranch, phaseLabel } from "./render-request-ticket.js"
import { renderLiveRequestRespondCard } from "./render-live-request-actions.js"
import type { LiveRequestItem, LiveRequestPhase } from "./render-requests.js"
import type { SiblingCockpits } from "./types.js"

function telemetryClassForIncidentStatus(status: IncidentStatus): string {
  switch (status) {
    case "resolved":
      return "st-aligned"
    case "investigating":
      return "st-stale"
    case "mitigated":
      return "st-unimplemented"
    case "open":
      return "st-drifted"
  }
}

function toneForSeverity(severity: IncidentSeverity): string {
  if (severity === "critical" || severity === "high") return "bad"
  if (severity === "medium") return "warn"
  return "other"
}

function telemetryClassForRequestPhase(phase: LiveRequestPhase): string {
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

function makeSection(title: string): HTMLElement {
  const sec = el("section", "drawer-section")
  sec.appendChild(el("h3", "lc-group-label", title))
  return sec
}

/** Populate the shared detail drawer for an Incident record. */
export function renderIncidentDrawer(
  headBadges: HTMLElement,
  titleEl: HTMLElement,
  bodyEl: HTMLElement,
  inc: IncidentOverviewItem,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
): void {
  headBadges.replaceChildren()
  headBadges.appendChild(makeTelemetryTag(inc.status, telemetryClassForIncidentStatus(inc.status)))
  headBadges.appendChild(makeMetaChip(inc.severity, toneForSeverity(inc.severity), "Severity"))
  const proj = el("span", "lc-kind-badge is-quiet", inc.project)
  proj.dataset.kind = "system"
  headBadges.appendChild(proj)
  headBadges.appendChild(el("span", "lc-mono lc-small-print", inc.id))

  titleEl.textContent = inc.title
  bodyEl.replaceChildren()

  const timing = makeSection("Timeline")
  const timingChips = el("div", "chip-row")
  timingChips.appendChild(makeMetaChip(formatTimestamp(inc.createdAt), undefined, "Created"))
  timingChips.appendChild(makeMetaChip(formatTimestamp(inc.updatedAt), undefined, "Updated"))
  if (inc.resolvedAt) timingChips.appendChild(makeMetaChip(formatTimestamp(inc.resolvedAt), "good", "Resolved"))
  timing.appendChild(timingChips)
  bodyEl.appendChild(timing)

  if (inc.triageSignals && inc.triageSignals.length > 0) {
    const triageSec = makeSection("Triage Signals")
    const row = el("div", "chip-row")
    appendIncidentTriageSignalChips(row, inc.triageSignals, inc.triageSignals.length)
    triageSec.appendChild(row)
    bodyEl.appendChild(triageSec)
  }

  if (inc.tags.length > 0) {
    const tagSec = makeSection("Tags")
    const row = el("div", "chip-row")
    for (const tag of inc.tags) row.appendChild(makeMetaChip(tag, undefined, "Tag"))
    tagSec.appendChild(row)
    bodyEl.appendChild(tagSec)
  }

  if (inc.rootCause) {
    const sec = makeSection("Root Cause")
    const pre = el("pre", "lc-text-well is-wrapped")
    pre.textContent = inc.rootCause
    sec.appendChild(pre)
    bodyEl.appendChild(sec)
  }

  if (inc.evidence) {
    const sec = makeSection("Evidence")
    const pre = el("pre", "lc-text-well is-wrapped")
    pre.textContent = inc.evidence
    sec.appendChild(pre)
    bodyEl.appendChild(sec)
  }

  const remSec = makeSection(`Remediation Tasks (${inc.remediationTasks.length})`)
  if (inc.remediationTasks.length === 0) {
    remSec.appendChild(el("p", "lc-small-print", "No remediation tasks linked yet."))
  } else {
    const row = el("div", "chip-row")
    for (const task of inc.remediationTasks) {
      const btn = el("button", "lc-button lc-button-small", `Open ${task.shortId}`)
      btn.type = "button"
      btn.addEventListener("click", () => onSelectTask(task.id))
      row.appendChild(btn)
    }
    remSec.appendChild(row)
  }
  bodyEl.appendChild(remSec)

  if (inc.requirements && inc.requirements.length > 0) {
    const reqSec = makeSection("Linked Requirements")
    const row = el("div", "chip-row")
    for (const ref of inc.requirements) {
      for (const id of ref.prqs ?? []) row.appendChild(makeRequirementBadge(cockpits, ref.project, "prq", id))
      for (const id of ref.ucs ?? []) row.appendChild(makeRequirementBadge(cockpits, ref.project, "uc", id))
      for (const id of ref.srqs ?? []) row.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    }
    reqSec.appendChild(row)
    bodyEl.appendChild(reqSec)
  }

  if (inc.commits.length > 0 || inc.requestIds.length > 0) {
    const traceSec = makeSection("Traceability")
    const row = el("div", "chip-row")
    for (const sha of inc.commits) row.appendChild(makeMetaChip(sha.slice(0, 10), undefined, "Commit"))
    for (const reqId of inc.requestIds) row.appendChild(makeMetaChip(reqId, undefined, "Request"))
    traceSec.appendChild(row)
    bodyEl.appendChild(traceSec)
  }
}

/** Populate the shared detail drawer for a Memory record. */
export function renderMemoryDrawer(
  headBadges: HTMLElement,
  titleEl: HTMLElement,
  bodyEl: HTMLElement,
  mem: MemoryOverviewItem,
  allMemories: readonly MemoryOverviewItem[],
  onSelectMemory: (memory: MemoryOverviewItem) => void,
): void {
  const isSuperseded = mem.supersededBy.length > 0
  headBadges.replaceChildren()
  headBadges.appendChild(makeTelemetryTag(isSuperseded ? "superseded" : "active", isSuperseded ? "st-quiet" : "st-aligned"))
  if (mem.kind) headBadges.appendChild(makeMetaChip(mem.kind, "accent", "Kind"))
  headBadges.appendChild(makeMetaChip(mem.date || mem.createdAt.slice(0, 10), undefined, "Date"))
  headBadges.appendChild(el("span", "lc-mono lc-small-print", mem.id))

  titleEl.textContent = mem.title
  bodyEl.replaceChildren()

  if (mem.tags.length > 0) {
    const tagSec = makeSection("Tags")
    const row = el("div", "chip-row")
    for (const tag of mem.tags) row.appendChild(makeMetaChip(tag, undefined, "Tag"))
    tagSec.appendChild(row)
    bodyEl.appendChild(tagSec)
  }

  const contentSec = makeSection("Memory Content")
  const pre = el("pre", "lc-text-well is-wrapped")
  pre.textContent = mem.body.trim()
  contentSec.appendChild(pre)
  bodyEl.appendChild(contentSec)

  if (mem.supersedes.length > 0 || mem.supersededBy.length > 0) {
    const lineageSec = makeSection("Supersession Lineage")
    const row = el("div", "chip-row")
    const byIdMap = new Map(allMemories.map((m) => [m.id, m]))
    for (const oldId of mem.supersedes) {
      const target = byIdMap.get(oldId)
      if (target) {
        const btn = el("button", "lc-button lc-button-small", `Supersedes: ${target.title}`)
        btn.type = "button"
        btn.addEventListener("click", () => onSelectMemory(target))
        row.appendChild(btn)
      } else {
        row.appendChild(makeMetaChip(oldId, "other", "Supersedes"))
      }
    }
    for (const newerId of mem.supersededBy) {
      const target = byIdMap.get(newerId)
      if (target) {
        const btn = el("button", "lc-button lc-button-small", `Replaced by: ${target.title}`)
        btn.type = "button"
        btn.addEventListener("click", () => onSelectMemory(target))
        row.appendChild(btn)
      } else {
        row.appendChild(makeMetaChip(newerId, "warn", "Replaced by"))
      }
    }
    lineageSec.appendChild(row)
    bodyEl.appendChild(lineageSec)
  }
}

/** Populate the shared detail drawer for an in-flight Live Request (clear action row + decision context first). */
export function renderLiveRequestDrawer(
  headBadges: HTMLElement,
  titleEl: HTMLElement,
  bodyEl: HTMLElement,
  req: LiveRequestItem,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
  onLoadSession?: (sessionId: string, highlightRequestId?: string) => void,
  onResumeSession?: (sessionId: string, ide?: string) => void,
  extra: {
    readonly onRequestClosed?: (req: LiveRequestItem, kind: "accepted" | "superseded") => void
    readonly onFocusSession?: (sessionId: string, ide?: string) => void
    readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
  } = {},
): void {
  headBadges.replaceChildren()
  headBadges.appendChild(makeTelemetryTag(phaseLabel(req.phase), telemetryClassForRequestPhase(req.phase)))
  if (req.ide) headBadges.appendChild(makeMetaChip(req.ide, "accent"))
  if (req.repoName) headBadges.appendChild(makeMetaChip(req.repoName))
  const compactId = el("span", "lc-mono lc-small-print", formatCompactRequestId(req.id))
  compactId.title = req.id
  headBadges.appendChild(compactId)

  titleEl.textContent = req.title
  bodyEl.replaceChildren()

  // 1. Decision context first (holds, questions, ambiguities, judgement validation)
  const nowMs = Date.now()
  const holdsSec = renderLiveRequestHoldsSection(req, nowMs)
  if (holdsSec) bodyEl.appendChild(holdsSec)

  if (req.awaitingQuestions.length > 0) {
    const qSec = makeSection("Awaiting Clarification")
    for (const q of req.awaitingQuestions) {
      const box = el("div", "lc-explain-box")
      box.dataset.tone = "bad"
      box.appendChild(el("p", "note-body", q))
      qSec.appendChild(box)
    }
    if (req.blockedPaths && req.blockedPaths.length > 0) {
      qSec.appendChild(el("p", "lc-small-print lc-mono", `Blocked paths: ${req.blockedPaths.join(", ")}`))
    }
    bodyEl.appendChild(qSec)
  }

  if (req.ambiguity) {
    const ambSec = makeSection(`Ambiguity (${req.ambiguity.verdict})`)
    const box = el("div", "lc-explain-box")
    box.dataset.tone = req.ambiguity.verdict === "blocking" ? "bad" : "warn"
    box.appendChild(el("p", "note-body", req.ambiguity.text))
    ambSec.appendChild(box)
    if (req.awaitingQuestions.length === 0 && req.blockedPaths && req.blockedPaths.length > 0) {
      ambSec.appendChild(el("p", "lc-small-print lc-mono", `Blocked paths: ${req.blockedPaths.join(", ")}`))
    }
    bodyEl.appendChild(ambSec)
  }

  if (req.validation) {
    const sec = makeSection(`Validation (${req.validation.verdict})`)
    const pre = el("pre", "lc-text-well is-wrapped")
    pre.textContent = req.validation.evidence || "No evidence recorded."
    sec.appendChild(pre)
    bodyEl.appendChild(sec)
  }

  if (req.noReplyDefault) {
    const sec = makeSection("No-Reply Default")
    const row = el("div", "chip-row")
    appendNoReplyDefaultChip(row, req.noReplyDefault)
    sec.appendChild(row)
    sec.appendChild(el("p", "record-prose", req.noReplyDefault.reason))
    bodyEl.appendChild(sec)
  }

  // 1b. Session liveness, linked task, worktree, and full stale-signal triage context
  const triageSec = renderLiveRequestTriageSection(req, nowMs, onSelectTask)
  if (triageSec) bodyEl.appendChild(triageSec)

  // 2. Direct in-UI Respond & Resolve pathway right beneath what is needed
  bodyEl.appendChild(
    renderLiveRequestRespondCard(req, {
      onSelectTask,
      ...(onLoadSession ? { onLoadSession } : {}),
      ...(extra.onFocusSession ? { onFocusSession: extra.onFocusSession } : {}),
      ...(onResumeSession ? { onResumeSession } : {}),
      ...(extra.onRequestClosed ? { onRequestClosed: extra.onRequestClosed } : {}),
      ...(extra.onToast ? { onToast: extra.onToast } : {}),
    }),
  )

  if (req.requestedAction) {
    const sec = makeSection("Requested Action")
    const pre = el("pre", "lc-text-well is-wrapped")
    pre.textContent = req.requestedAction
    sec.appendChild(pre)
    bodyEl.appendChild(sec)
  }

  if (req.expectedResult) {
    const sec = makeSection("Expected Result")
    const pre = el("pre", "lc-text-well is-wrapped")
    pre.textContent = req.expectedResult
    sec.appendChild(pre)
    bodyEl.appendChild(sec)
  }

  if (req.higherGoal) {
    const sec = makeSection("Higher Goal")
    sec.appendChild(el("p", "record-prose", req.higherGoal))
    bodyEl.appendChild(sec)
  }

  // 3. Structured passive session & timing facts (zero mixed button/fact pill soup)
  const metaSec = makeSection("Session & Timing")
  const dl = el("dl", "lc-fact-list")
  const addFact = (label: string, value: string | Node, mono = false): void => {
    dl.appendChild(el("dt", "", label))
    const dd = el("dd", mono ? "lc-mono" : "")
    if (typeof value === "string") dd.textContent = value
    else dd.appendChild(value)
    dl.appendChild(dd)
  }
  addFact("Session", makeSessionBadge(cockpits, req.session))
  if (req.repoName) addFact("Repository", req.repoName, true)
  const conciseBranch = formatConciseBranch(req.branch, req.session)
  if (conciseBranch) addFact("Branch", conciseBranch, true)
  addFact("Started", formatRelativeTime(req.receivedAt))
  addFact("Updated", formatTimestamp(req.updatedAt), true)
  addFact("Request ID", req.id, true)
  if (req.continues) addFact("Continues", req.continues, true)
  metaSec.appendChild(dl)
  bodyEl.appendChild(metaSec)

  if (req.tags.length > 0) {
    const tagSec = makeSection("Tags (inherited)")
    const row = el("div", "chip-row")
    for (const tag of req.tags) row.appendChild(makeMetaChip(tag, undefined, "Tag"))
    tagSec.appendChild(row)
    bodyEl.appendChild(tagSec)
  }

  if (req.requirements.length > 0) {
    const reqSec = makeSection("Governing Requirements")
    const row = el("div", "chip-row")
    for (const ref of req.requirements) {
      for (const id of ref.prqs ?? []) row.appendChild(makeRequirementBadge(cockpits, ref.project, "prq", id))
      for (const id of ref.ucs ?? []) row.appendChild(makeRequirementBadge(cockpits, ref.project, "uc", id))
      for (const id of ref.srqs ?? []) row.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
    }
    reqSec.appendChild(row)
    bodyEl.appendChild(reqSec)
  }

  if (req.paths.length > 0) {
    const sec = makeSection(`Touched Files (${req.pathsCount})`)
    const pre = el("pre", "lc-text-well is-wrapped lc-mono")
    pre.textContent = req.paths.join("\n")
    sec.appendChild(pre)
    bodyEl.appendChild(sec)
  }
}
