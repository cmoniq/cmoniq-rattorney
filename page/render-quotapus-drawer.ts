import {
  el,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  makeLoadingState,
  makeMetaChip,
  makeTelemetryTag,
} from "./element.js"
import type { TaskLaunchController } from "./ide-launch.js"
import type { LaunchQuotapusSummary } from "./launch-types.js"
import type { PageElements } from "./page-elements.js"
import { toneForPace } from "./render-launch-sections.js"
import {
  buildTopRecommendationSummary,
  ideDisplayName,
  renderPoolsLedgerPanel,
  toneForShare,
} from "./render-quotapus-cards.js"

export interface QuotapusSliderController {
  open(): void
  close(): void
  isOpen(): boolean
  refresh(force?: boolean): Promise<void>
  getSummary(): LaunchQuotapusSummary | null
}

function makeStatusSvg(kind: "route" | "warn" | "bad"): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("class", "lc-icon")
  svg.setAttribute("viewBox", "0 0 16 16")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.8")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")

  if (kind === "route") {
    const circle = document.createElementNS(ns, "circle")
    circle.setAttribute("cx", "8")
    circle.setAttribute("cy", "8")
    circle.setAttribute("r", "6.2")
    const path = document.createElementNS(ns, "path")
    path.setAttribute("d", "M5.5 8h5M8.2 5.5L10.7 8l-2.5 2.5")
    svg.appendChild(circle)
    svg.appendChild(path)
  } else {
    const circle = document.createElementNS(ns, "circle")
    circle.setAttribute("cx", "8")
    circle.setAttribute("cy", "8")
    circle.setAttribute("r", "6.2")
    const path = document.createElementNS(ns, "path")
    path.setAttribute("d", "M8 4.8v3.8M8 11.2h.01")
    svg.appendChild(circle)
    svg.appendChild(path)
  }
  return svg
}

function renderQuotapusBody(
  dom: PageElements,
  data: LaunchQuotapusSummary | null,
  loading: boolean,
  error: string | null,
  launcher: TaskLaunchController,
  onClose: () => void,
  onRetry: () => void,
): void {
  dom.quotapusHeadBadges.replaceChildren()
  dom.quotapusBody.replaceChildren()

  if (error && !data) {
    dom.quotapusHeadBadges.appendChild(makeTelemetryTag("error", "st-drifted"))
    const box = el("section", "lc-explain-box bad")
    box.appendChild(makeStatusSvg("bad"))
    const content = el("div", "lc-quotapus-banner-copy")
    content.appendChild(el("strong", "lc-explain-label", "Could not reach quotapus"))
    content.appendChild(el("p", "", error))
    const retry = el("button", "lc-button lc-button-small", "Retry")
    retry.type = "button"
    retry.addEventListener("click", onRetry)
    content.appendChild(retry)
    box.appendChild(content)
    dom.quotapusBody.appendChild(box)
    return
  }

  if (!data || loading) {
    dom.quotapusHeadBadges.appendChild(makeTelemetryTag("reading", "st-unimplemented"))
    dom.quotapusBody.appendChild(makeLoadingState("Reading live 5-hour and weekly room…"))
    return
  }

  const online = data.state === "online"
  dom.quotapusHeadBadges.appendChild(makeTelemetryTag(online ? "online" : "offline", online ? "st-aligned" : "st-drifted"))
  const readNote = el(
    "span",
    "lc-small-print",
    `${data.strategy ? `${data.strategy} · ` : ""}Updated ${formatRelativeTime(data.readAt)}`,
  )
  readNote.title = formatTimestamp(data.readAt)
  dom.quotapusHeadBadges.appendChild(readNote)

  if (!online) {
    const box = el("section", "lc-explain-box warn")
    box.appendChild(makeStatusSvg("warn"))
    const content = el("div", "lc-quotapus-banner-copy")
    content.appendChild(el("strong", "lc-explain-label", "Quotapus gateway offline"))
    content.appendChild(el("p", "", data.reason || "Start quotapus (`quotapus serve`) to inspect live subscription room."))
    box.appendChild(content)
    dom.quotapusBody.appendChild(box)
  }

  // 1. Primary routing verdict (`lc-explain-box.good` with leading SVG icon & single primary CTA)
  const topRec = data.recommended[0]
  if (topRec) {
    const boxTone = topRec.paceStatus === "overburning" ? "warn" : "good"
    const box = el("section", `lc-explain-box ${boxTone}`)
    box.appendChild(makeStatusSvg("route"))

    const body = el("div", "lc-quotapus-banner-body")
    const copy = el("div", "lc-quotapus-banner-copy")
    copy.appendChild(
      el("strong", "lc-explain-label", `Use ${topRec.label} (${topRec.pool}) next`),
    )
    copy.appendChild(el("p", "", buildTopRecommendationSummary(topRec)))
    body.appendChild(copy)

    const ide = data.topSuggestion?.ide ?? topRec.ide
    const model = data.topSuggestion?.model ?? topRec.suggestedModel
    if (ide) {
      const launchBtn = el("button", "lc-button lc-button-primary lc-button-small", `Launch ${ideDisplayName(ide)}`)
      launchBtn.type = "button"
      launchBtn.addEventListener("click", () => {
        launcher.applyRecommendation(ide, model)
        onClose()
        launcher.openComposer()
      })
      body.appendChild(launchBtn)
    }
    box.appendChild(body)
    dom.quotapusBody.appendChild(box)
  }

  // 2. Unified Subscription Pools Ledger (all active + exhausted pools in one aligned Ligne Claire table)
  if (data.recommended.length > 0 || data.excluded.length > 0) {
    dom.quotapusBody.appendChild(renderPoolsLedgerPanel(data.recommended, data.excluded, launcher, onClose))
  }

  // 3. Collapsed Gateway & Served Models diagnostics
  const diagFold = el("details", "lc-fold-card")
  diagFold.appendChild(el("summary", "", `Gateway & served models (${data.servedModels.length})`))
  const diagBody = el("div", "lc-fold-card-body lc-quotapus-diag-body")
  const facts = el("dl", "lc-fact-list")
  facts.appendChild(el("dt", "", "Endpoint"))
  facts.appendChild(el("dd", "lc-mono", data.baseUrl))
  if (data.strategy) {
    facts.appendChild(el("dt", "", "Strategy"))
    facts.appendChild(el("dd", "", data.strategy))
  }
  facts.appendChild(el("dt", "", "Last read"))
  facts.appendChild(el("dd", "lc-mono", formatTimestamp(data.readAt)))
  diagBody.appendChild(facts)

  if (data.servedModels.length > 0) {
    const modelChips = el("div", "lc-quotapus-chips")
    for (const model of data.servedModels) modelChips.appendChild(makeMetaChip(model))
    diagBody.appendChild(modelChips)
  }
  diagFold.appendChild(diagBody)
  dom.quotapusBody.appendChild(diagFold)
}

/** Create the edge-attached Quotapus pull-tab + right-hand slide-over advisor controller. */
export function createQuotapusSliderController(
  dom: PageElements,
  launcher: TaskLaunchController,
  onUpdate?: (summary: LaunchQuotapusSummary | null) => void,
): QuotapusSliderController {
  let data: LaunchQuotapusSummary | null = null
  let loading = false
  let error: string | null = null
  let lastTriggerEl: HTMLElement | null = null

  const isOpen = (): boolean => dom.quotapusDrawer.dataset.open === "true"

  const updatePullTab = (): void => {
    dom.quotapusBtnLabel.textContent = "Quotapus"
    if (!data) {
      dom.quotapusBtnDot.dataset.tone = "open"
      dom.quotapusBtn.title = "Open Quotapus subscription room advisor"
      return
    }
    if (data.state === "offline") {
      dom.quotapusBtnDot.dataset.tone = "warn"
      dom.quotapusBtn.title = "Quotapus offline — click to inspect"
      return
    }
    const top = data.recommended[0]
    if (top) {
      dom.quotapusBtnDot.dataset.tone = toneForPace(top.paceStatus) ?? toneForShare(top.usableShareLeft)
      dom.quotapusBtn.title = `Quotapus: Use ${top.label} (${top.pool}) next — ${formatPercent(top.usableShareLeft)} room`
    } else {
      dom.quotapusBtnDot.dataset.tone = "bad"
      dom.quotapusBtn.title = "Quotapus: all pools exhausted"
    }
  }

  const draw = (): void => {
    updatePullTab()
    if (!isOpen()) return
    renderQuotapusBody(dom, data, loading && !data, error, launcher, close, () => void refresh(true))
  }

  const refresh = async (force = false): Promise<void> => {
    if (loading && !force) return
    loading = true
    if (force) data = null
    dom.quotapusRefreshBtn.disabled = true
    if (!data) draw()
    try {
      const res = await fetch(force ? "/api/quotapus?refresh=1" : "/api/quotapus", { cache: "no-store" })
      const payload = (await res.json()) as { quotapus?: LaunchQuotapusSummary; detail?: string }
      if (!res.ok || !payload.quotapus) throw new Error(payload.detail || `HTTP ${res.status}`)
      data = payload.quotapus
      error = null
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    } finally {
      loading = false
      dom.quotapusRefreshBtn.disabled = false
      draw()
      onUpdate?.(data)
    }
  }

  const open = (): void => {
    if (document.activeElement instanceof HTMLElement && !dom.quotapusDrawer.contains(document.activeElement)) {
      lastTriggerEl = document.activeElement
    }
    dom.quotapusBackdrop.hidden = false
    dom.quotapusDrawer.dataset.open = "true"
    dom.quotapusPanel.setAttribute("aria-hidden", "false")
    dom.quotapusBtn.setAttribute("aria-expanded", "true")
    draw()
    void refresh(false)
  }

  const close = (): void => {
    dom.quotapusDrawer.dataset.open = "false"
    dom.quotapusPanel.setAttribute("aria-hidden", "true")
    dom.quotapusBackdrop.hidden = true
    dom.quotapusBtn.setAttribute("aria-expanded", "false")
    if (lastTriggerEl && lastTriggerEl.isConnected) lastTriggerEl.focus()
    lastTriggerEl = null
  }

  dom.quotapusBtn.addEventListener("click", () => (isOpen() ? close() : open()))
  dom.quotapusCloseBtn.addEventListener("click", close)
  dom.quotapusBackdrop.addEventListener("click", close)
  dom.quotapusRefreshBtn.addEventListener("click", () => void refresh(true))

  void refresh(false)

  return { open, close, isOpen, refresh, getSummary: () => data }
}
