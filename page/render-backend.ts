import { resolveParkedConflict, type ConflictKeepChoice } from "./action-client.js"
import { el, formatDurationHours, formatRelativeTime, formatTimestamp, makeMetaChip } from "./element.js"
import type { PageElements } from "./page-elements.js"
import type { ParkedConflictSummary } from "./render-conflict-drawer.js"
import { renderConflictsInspector } from "./render-conflicts.js"

export type {
  ConflictFieldCategory, ConflictFieldChange, ConflictSideSummary,
  ParkedConflictDiffSummary, ParkedConflictSummary,
} from "./render-conflict-drawer.js"

export type BackendMode = "split" | "local" | "couchdb" | "remote" | "memory"
export type BackendOverallState = "healthy" | "attention" | "degraded" | "offline"
export type BackendLegState = "online" | "standby" | "attention" | "degraded" | "offline"

export interface BackendLegStatus {
  readonly id: "local" | "shared" | "primary" | "cache"
  readonly title: string
  readonly kind: string
  readonly state: BackendLegState
  readonly stateLabel: string
  readonly owns: readonly string[]
  readonly endpoint?: string
  readonly upstreamEndpoint?: string
  readonly detail?: string
  readonly roleSummary: string
}

export interface BackendOfflineDetails {
  readonly enabled: boolean
  readonly degraded: boolean
  readonly cacheDir: string
  readonly offlineSince?: string
  readonly snapshotAgeSeconds?: number
  readonly pendingWrites: number
  readonly parkedConflicts: number
  readonly conflicts?: readonly ParkedConflictSummary[]
}

export interface BackendConfigSummary {
  readonly source: "config-file" | "env-override" | "default"
  readonly configFile?: string
  readonly envOverrides: readonly string[]
  readonly configuredBackend: string
  readonly offlineCacheEnabled: boolean
  readonly timeoutMs?: number
}

export interface BackendTopologyStatus {
  readonly checkedAt: string
  readonly mode: BackendMode
  readonly state: BackendOverallState
  readonly badgeLabel: string
  readonly headline: string
  readonly summary: string
  readonly legs: readonly BackendLegStatus[]
  readonly offline?: BackendOfflineDetails
  readonly config: BackendConfigSummary
}

export interface BackendStatusController {
  readonly update: (status: BackendTopologyStatus | undefined) => void
  readonly refresh: () => Promise<void>
  readonly setOpen: (open: boolean) => void
  readonly isOpen: () => boolean
}

function toneForOverall(state: BackendOverallState): string {
  return state === "healthy" ? "good" : state === "offline" ? "bad" : "warn"
}
function telemetryClassForOverall(state: BackendOverallState): string {
  return state === "healthy" ? "st-aligned" : state === "offline" ? "st-drifted" : "st-stale"
}
function toneForLeg(state: BackendLegState): string {
  return state === "online" ? "good" : state === "standby" ? "open" : state === "offline" ? "bad" : "warn"
}
function telemetryClassForLeg(state: BackendLegState): string {
  return state === "online" ? "st-aligned" : state === "standby" ? "st-unimplemented" : state === "offline" ? "st-drifted" : "st-stale"
}

function formatAgeSeconds(seconds: number | undefined): string {
  if (seconds === undefined || Number.isNaN(seconds) || seconds < 0) return "—"
  if (seconds < 60) return `${Math.round(seconds)}s`
  return formatDurationHours(seconds / 3600)
}

function makeTelemetryTag(label: string, telemetryClass: string): HTMLSpanElement {
  const tag = el("span", `lc-telemetry-tag ${telemetryClass}`)
  tag.appendChild(el("span", "lc-telemetry-led"))
  tag.appendChild(document.createTextNode(label))
  return tag
}

function addFact(dl: HTMLDListElement, label: string, value: string, mono = false): void {
  dl.appendChild(el("dt", "", label))
  dl.appendChild(el("dd", mono ? "lc-mono" : "", value))
}

function appendCode(parent: HTMLElement, text: string): void {
  parent.appendChild(el("code", "lc-mono", text))
}

function makeCallout(tone: "bad" | "warn", title: string, populate: (p: HTMLParagraphElement) => void): HTMLElement {
  const box = el("div", "lc-explain-box")
  box.dataset.tone = tone
  const content = el("div")
  content.appendChild(el("strong", "lc-explain-label", title))
  const p = el("p", "backend-callout-text")
  populate(p)
  content.appendChild(p)
  box.appendChild(content)
  return box
}

function renderCallout(status: BackendTopologyStatus): HTMLElement | undefined {
  const offline = status.offline
  if (status.state === "offline") {
    const failingLeg = status.legs.find((l) => l.state === "offline")
    return makeCallout("bad", "Backend unreachable", (p) => {
      if (failingLeg?.detail) p.appendChild(document.createTextNode(`${failingLeg.detail}. `))
      p.appendChild(document.createTextNode("Run "))
      appendCode(p, "rattorney store health")
      p.appendChild(document.createTextNode(" to inspect connectivity and credentials."))
    })
  }
  if (offline?.degraded) {
    const since = offline.offlineSince ? ` since ${formatTimestamp(offline.offlineSince)}` : ""
    return makeCallout("warn", "Degraded mode — serving offline cache", (p) => {
      p.appendChild(
        document.createTextNode(
          `Shared remote server unreachable${since}. Reads come from the local snapshot (${formatAgeSeconds(offline.snapshotAgeSeconds)} old); ${offline.pendingWrites} write(s) queued. Run `,
        ),
      )
      appendCode(p, "rattorney sync")
      p.appendChild(document.createTextNode(" once online."))
    })
  }
  if (offline && (offline.parkedConflicts > 0 || offline.pendingWrites > 0)) {
    return makeCallout("warn", "Offline cache needs attention", (p) => {
      if (offline.parkedConflicts > 0) {
        p.appendChild(document.createTextNode(`${offline.parkedConflicts} parked conflict(s) — inspect with `))
        appendCode(p, "rattorney conflict list")
        p.appendChild(document.createTextNode(" and resolve with "))
        appendCode(p, "rattorney conflict resolve --id <id>")
        p.appendChild(document.createTextNode("."))
      }
      if (offline.pendingWrites > 0) {
        if (offline.parkedConflicts > 0) p.appendChild(document.createTextNode(" "))
        p.appendChild(document.createTextNode(`${offline.pendingWrites} queued write(s) waiting to sync — run `))
        appendCode(p, "rattorney sync")
        p.appendChild(document.createTextNode("."))
      }
    })
  }
  return undefined
}

function renderLegCard(leg: BackendLegStatus, offline: BackendOfflineDetails | undefined): HTMLElement {
  const card = el("article", "lc-card is-compact backend-leg-card")
  card.dataset.tone = toneForLeg(leg.state)
  card.dataset.leg = leg.id

  const head = el("div", "lc-card-head")
  head.appendChild(el("h3", "", leg.title))
  head.appendChild(makeTelemetryTag(leg.stateLabel, telemetryClassForLeg(leg.state)))
  card.appendChild(head)

  const ownsRow = el("div", "chip-row")
  ownsRow.appendChild(el("span", "lc-group-label", "Owns"))
  for (const kind of leg.owns) ownsRow.appendChild(makeMetaChip(kind))
  card.appendChild(ownsRow)

  const dl = el("dl", "lc-fact-list")
  addFact(dl, "Transport", leg.kind, true)
  if (leg.endpoint) addFact(dl, leg.id === "local" || leg.id === "cache" ? "Path" : "Endpoint", leg.endpoint, true)
  if (leg.upstreamEndpoint) addFact(dl, "Upstream", leg.upstreamEndpoint, true)
  if (leg.detail) addFact(dl, "Status", leg.detail)
  if (leg.id === "cache" && offline) {
    addFact(dl, "Snapshot age", formatAgeSeconds(offline.snapshotAgeSeconds), true)
    addFact(dl, "Queued writes", String(offline.pendingWrites), true)
    addFact(dl, "Parked conflicts", String(offline.parkedConflicts), true)
    if (offline.offlineSince) addFact(dl, "Offline since", formatTimestamp(offline.offlineSince), true)
  }
  card.appendChild(dl)

  card.appendChild(el("p", "lc-small-print backend-leg-role", leg.roleSummary))
  return card
}

/** Controller managing the top-bar backend indicator button and collapsible topology panel. */
export function createBackendStatusController(
  dom: PageElements,
  onSelectTask?: (taskId: string) => void,
  callbacks: {
    readonly onInspectConflict?: (conflict: ParkedConflictSummary) => void
    readonly onConflictResolved?: (backend: BackendTopologyStatus, message: string) => void
    readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
  } = {},
): BackendStatusController {
  let latest: BackendTopologyStatus | undefined
  let panelOpen = false
  let checking = false

  const setPopoverOpen = (open: boolean): void => {
    dom.syncPopover.hidden = !open
    dom.syncMenuBtn.setAttribute("aria-expanded", String(open))
  }

  const syncButton = (): void => {
    dom.backendBtn.setAttribute("aria-expanded", String(panelOpen))
    dom.backendPanel.hidden = !panelOpen
    const popoverTitle = dom.syncPopover.querySelector("#sync-popover-title")
    if (!latest) {
      dom.backendBtn.hidden = false
      dom.backendBtnLabel.textContent = "Backend…"
      dom.backendBtnDot.removeAttribute("data-tone")
      dom.syncBtnLabel.textContent = "Sync"
      dom.syncBtnDot.hidden = false
      dom.syncBtnDot.removeAttribute("data-tone")
      if (popoverTitle) popoverTitle.textContent = "Sync & storage"
      return
    }
    const isSoloLocalHealthy = (latest.mode === "local" || latest.mode === "memory") && latest.state === "healthy"
    const tone = toneForOverall(latest.state)
    dom.backendBtn.hidden = isSoloLocalHealthy
    if (isSoloLocalHealthy && panelOpen) {
      panelOpen = false
      dom.backendPanel.hidden = true
      dom.backendBtn.setAttribute("aria-expanded", "false")
    }
    dom.backendBtnLabel.textContent = latest.badgeLabel
    dom.backendBtnDot.dataset.tone = tone
    dom.backendBtn.title = `${latest.headline} — ${latest.summary} (Click to inspect)`
    dom.syncBtnDot.hidden = isSoloLocalHealthy
    dom.syncBtnDot.dataset.tone = tone
    dom.syncBtnLabel.textContent = isSoloLocalHealthy ? "Refresh" : latest.state === "offline" ? "Offline" : latest.state === "healthy" ? "Sync" : "Sync!"
    if (popoverTitle) popoverTitle.textContent = isSoloLocalHealthy ? "Refresh" : "Sync & storage"
    dom.syncMenuBtn.title = isSoloLocalHealthy ? "Live auto-refresh & manual refresh" : `${latest.badgeLabel} — ${latest.headline}`
  }

  const renderPanel = (): void => {
    dom.backendPanel.replaceChildren()
    if (!latest) return

    const head = el("div", "lc-panel-head")
    const left = el("div", "chip-row")
    const dot = el("span", "lc-dot")
    dot.dataset.tone = toneForOverall(latest.state)
    left.appendChild(dot)
    left.appendChild(el("h2", "", "Storage Backends"))
    left.appendChild(makeMetaChip(latest.mode === "split" ? "Split mode" : `${latest.mode} mode`, "open"))
    left.appendChild(makeTelemetryTag(latest.state, telemetryClassForOverall(latest.state)))
    head.appendChild(left)

    const right = el("div", "chip-row")
    right.appendChild(el("span", "lc-small-print", `Checked ${formatRelativeTime(latest.checkedAt)}`))
    const checkBtn = el("button", "lc-button lc-button-small", checking ? "Checking…" : "Check health")
    checkBtn.type = "button"
    checkBtn.disabled = checking
    checkBtn.addEventListener("click", () => void refresh())
    right.appendChild(checkBtn)

    const closeBtn = el("button", "lc-icon-button is-quiet")
    closeBtn.type = "button"
    closeBtn.setAttribute("aria-label", "Hide storage backends panel")
    closeBtn.textContent = "×"
    closeBtn.addEventListener("click", () => setOpen(false))
    right.appendChild(closeBtn)
    head.appendChild(right)
    dom.backendPanel.appendChild(head)

    const body = el("div", "lc-panel-body backend-body")
    const intro = el("div", "backend-intro")
    intro.appendChild(el("strong", "", latest.headline))
    intro.appendChild(el("p", "lc-small-print backend-summary", latest.summary))
    body.appendChild(intro)

    const callout = renderCallout(latest)
    if (callout) body.appendChild(callout)

    if (latest.offline?.conflicts && latest.offline.conflicts.length > 0) {
      const handleResolve = (
        conflictId: string,
        keep: ConflictKeepChoice,
        btns: HTMLButtonElement[],
        errorBox: HTMLElement,
      ): void => {
        errorBox.hidden = true
        for (const b of btns) b.disabled = true
        void resolveParkedConflict(conflictId, keep).then((res) => {
          for (const b of btns) b.disabled = false
          if (!res.ok) {
            errorBox.replaceChildren(el("p", "note-body", res.detail))
            errorBox.hidden = false
            return
          }
          latest = res.backend
          syncButton()
          renderPanel()
          callbacks.onConflictResolved?.(
            res.backend,
            `Resolved conflict (kept ${keep === "remote" || keep === "board" ? "remote" : "local"})`,
          )
        })
      }
      body.appendChild(renderConflictsInspector(latest.offline.conflicts, onSelectTask, handleResolve, callbacks.onToast, callbacks.onInspectConflict))
    }

    const legsGrid = el("div", "backend-legs")
    for (const leg of latest.legs) {
      legsGrid.appendChild(renderLegCard(leg, latest.offline))
    }
    body.appendChild(legsGrid)

    const configRow = el("div", "chip-row backend-config-row")
    const srcLabel =
      latest.config.source === "env-override"
        ? `Env overrides (${latest.config.envOverrides.join(", ")})`
        : latest.config.source === "config-file"
          ? latest.config.configFile ?? "config.json"
          : "Built-in defaults"
    configRow.appendChild(makeMetaChip(srcLabel, undefined, "Config"))
    configRow.appendChild(makeMetaChip(latest.config.configuredBackend, undefined, "Backend"))
    configRow.appendChild(
      makeMetaChip(latest.config.offlineCacheEnabled ? "Enabled" : "Off", latest.config.offlineCacheEnabled ? "good" : undefined, "Offline cache"),
    )
    if (latest.config.timeoutMs !== undefined) {
      configRow.appendChild(makeMetaChip(`${latest.config.timeoutMs} ms`, undefined, "Timeout"))
    }
    configRow.appendChild(makeMetaChip("Read + targeted actions", "open", "UI access"))
    body.appendChild(configRow)

    dom.backendPanel.appendChild(body)
  }

  const update = (status: BackendTopologyStatus | undefined): void => {
    latest = status
    syncButton()
    if (panelOpen) renderPanel()
  }

  const setOpen = (open: boolean): void => {
    panelOpen = open
    syncButton()
    if (panelOpen) renderPanel()
  }

  const refresh = async (): Promise<void> => {
    if (checking) return
    checking = true
    if (panelOpen) renderPanel()
    try {
      const res = await fetch("/api/backend", { cache: "no-store" })
      if (res.ok) {
        const payload = (await res.json()) as { backend?: BackendTopologyStatus }
        if (payload.backend) latest = payload.backend
      }
    } catch {
      // Preserve last status if UI server itself is unreachable.
    } finally {
      checking = false
      syncButton()
      if (panelOpen) renderPanel()
    }
  }

  dom.syncMenuBtn.addEventListener("click", (evt) => {
    evt.stopPropagation()
    setPopoverOpen(dom.syncPopover.hidden)
  })
  dom.backendBtn.addEventListener("click", () => {
    setPopoverOpen(false)
    setOpen(!panelOpen)
  })
  document.addEventListener("click", (evt) => {
    if (!dom.syncPopover.hidden && !dom.syncPopover.contains(evt.target as Node)) setPopoverOpen(false)
  })
  window.addEventListener("keydown", (evt) => {
    if (evt.key === "Escape" && !dom.syncPopover.hidden) {
      evt.preventDefault()
      setPopoverOpen(false)
      dom.syncMenuBtn.focus()
    }
  })

  return { update, refresh, setOpen, isOpen: () => panelOpen }
}
