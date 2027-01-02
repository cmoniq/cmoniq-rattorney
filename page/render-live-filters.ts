import { el } from "./element.js"
import type {
  LiveRequestFilterMode,
  LiveRequestPhase,
  LiveRequestsResponse,
  LiveStreamStatus,
} from "./render-request-ticket.js"

interface PipelineStageSpec {
  readonly phase: LiveRequestPhase
  readonly label: string
  readonly tone: string
}

const PIPELINE_STAGES: readonly PipelineStageSpec[] = [
  { phase: "question", label: "Question", tone: "bad" },
  { phase: "blocked", label: "Blocked", tone: "bad" },
  { phase: "judgement-needed", label: "Judgement", tone: "warn" },
  { phase: "unvalidated", label: "Unvalidated", tone: "bad" },
  { phase: "working", label: "Working", tone: "warn" },
  { phase: "reading", label: "Reading", tone: "open" },
  { phase: "validated", label: "Validated", tone: "good" },
]

function streamStatusLabel(status: LiveStreamStatus): { text: string; tone: string } {
  switch (status) {
    case "live":
      return { text: "Live stream connected", tone: "good" }
    case "polling":
      return { text: "Live polling active", tone: "open" }
    case "paused":
      return { text: "Live paused", tone: "other" }
    case "error":
      return { text: "Reconnecting…", tone: "bad" }
    case "connecting":
    default:
      return { text: "Connecting…", tone: "open" }
  }
}

export function renderLiveHeaderRow(
  data: LiveRequestsResponse,
  streamStatus: LiveStreamStatus,
  freshSessionsTotal: number,
  staleSessionsTotal: number,
  externalCount: number,
): HTMLElement {
  const streamMeta = streamStatusLabel(streamStatus)
  const headerRow = el("div", "live-header-row")
  const headLeft = el("div", "chip-row")
  const isError = streamStatus === "error"
  const statusChip = el("span", isError ? "lc-meta-chip live-stream-chip" : "lc-small-print live-stream-chip")
  if (isError) statusChip.dataset.tone = "bad"
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  if (streamStatus === "live" || streamStatus === "error") dot.dataset.tone = streamMeta.tone
  statusChip.appendChild(dot)
  statusChip.appendChild(document.createTextNode(streamMeta.text))
  headLeft.appendChild(statusChip)
  headerRow.appendChild(headLeft)

  const statsParts = [
    `${data.counts.needsAttention} needing you`,
    `${freshSessionsTotal} active (<2h)`,
    ...(staleSessionsTotal > 0 ? [`${staleSessionsTotal} stale`] : []),
    ...(externalCount > 0 ? [`${externalCount} external`] : []),
    new Date(data.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }),
  ]
  headerRow.appendChild(el("span", "lc-small-print", statsParts.join(" · ")))
  return headerRow
}

export function renderLivePhaseStrip(
  data: LiveRequestsResponse,
  filterMode: LiveRequestFilterMode,
  onFilterChange: (mode: LiveRequestFilterMode) => void,
): HTMLElement {
  const phaseItems: Array<{ readonly mode: LiveRequestFilterMode; readonly label: string; readonly count: number; readonly tone?: string }> = [
    { mode: "all", label: "All active", count: data.counts.total },
    { mode: "attention", label: "Needs you", count: data.counts.needsAttention, ...(data.counts.needsAttention > 0 ? { tone: "bad" } : {}) },
  ]
  for (const stage of PIPELINE_STAGES) {
    const count = data.counts.byPhase[stage.phase]
    if (count > 0 || filterMode === stage.phase || stage.phase === "working") {
      phaseItems.push({
        mode: stage.phase,
        label: stage.label,
        count,
      })
    }
  }
  const phaseStrip = el("div", "lc-summary-strip")
  phaseStrip.setAttribute("role", "group")
  phaseStrip.setAttribute("aria-label", "Filter live requests by phase")
  for (const item of phaseItems) {
    const active = filterMode === item.mode
    const btn = el("button", "lc-summary-item")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(active))
    if (item.tone) btn.dataset.tone = item.tone
    btn.appendChild(el("span", "lc-summary-value", String(item.count)))
    btn.appendChild(el("span", "lc-summary-label", item.label))
    btn.addEventListener("click", () => onFilterChange(active && item.mode !== "all" ? "all" : item.mode))
    phaseStrip.appendChild(btn)
  }
  return phaseStrip
}

export function renderLiveSessionFilterBar(
  data: LiveRequestsResponse,
  selectedSession: string,
  onSessionChange: (session: string) => void,
): HTMLElement | undefined {
  const ideCounts = new Map<string, number>()
  const repoCounts = new Map<string, number>()
  for (const ses of data.sessions) {
    if (ses.ide) ideCounts.set(ses.ide, (ideCounts.get(ses.ide) ?? 0) + 1)
    if (ses.repoName) repoCounts.set(ses.repoName, (repoCounts.get(ses.repoName) ?? 0) + 1)
  }
  if (ideCounts.size <= 1 && repoCounts.size <= 1 && !selectedSession) return undefined

  const pills = el("div", "chip-row live-filter-bar")
  const allBtn = el("button", "lc-choice-pill", "All sessions")
  allBtn.type = "button"
  allBtn.setAttribute("aria-pressed", String(!selectedSession))
  allBtn.addEventListener("click", () => onSessionChange(""))
  pills.appendChild(allBtn)

  if (selectedSession && !selectedSession.startsWith("ide:") && !selectedSession.startsWith("repo:")) {
    const shortSel = selectedSession.length > 10 ? selectedSession.slice(0, 8) : selectedSession
    const sesPill = el("button", "lc-choice-pill", `Session ${shortSel} ×`)
    sesPill.type = "button"
    sesPill.title = `Filtered to session ${selectedSession} — click to show all sessions`
    sesPill.dataset.activeSessionFilter = selectedSession
    sesPill.setAttribute("aria-pressed", "true")
    sesPill.addEventListener("click", () => onSessionChange(""))
    pills.appendChild(sesPill)
  }
  if (ideCounts.size > 1) {
    for (const [ideName, count] of [...ideCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      const key = `ide:${ideName}`
      const btn = el("button", "lc-choice-pill")
      btn.type = "button"
      btn.setAttribute("aria-pressed", String(selectedSession === key))
      btn.appendChild(document.createTextNode(`${ideName} `))
      btn.appendChild(el("span", "lc-mono", String(count)))
      btn.addEventListener("click", () => onSessionChange(selectedSession === key ? "" : key))
      pills.appendChild(btn)
    }
  }
  if (repoCounts.size > 1) {
    for (const [repoName, count] of [...repoCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5)) {
      const key = `repo:${repoName}`
      const btn = el("button", "lc-choice-pill")
      btn.type = "button"
      btn.setAttribute("aria-pressed", String(selectedSession === key))
      btn.appendChild(document.createTextNode(`${repoName} `))
      btn.appendChild(el("span", "lc-mono", String(count)))
      btn.addEventListener("click", () => onSessionChange(selectedSession === key ? "" : key))
      pills.appendChild(btn)
    }
  }
  return pills
}
