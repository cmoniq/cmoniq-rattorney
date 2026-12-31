import { el, formatRelativeTime, makeMetaChip } from "./element.js"
import { appendLiveRequestContextChips, buildLiveContextSummaryLine } from "./render-decision-context.js"
import type { OverviewNeedsCallbacks, OverviewStaleActionResult } from "./render-overview-needs.js"
import { phaseBadgeForLive, snippetForLiveAttention } from "./render-overview-needs-rows.js"
import type { LiveRequestItem } from "./render-requests.js"

const ACTIVE_LIVE_WINDOW_MS = 2 * 60 * 60_000

/**
 * Stale triage signals indicating a dead/obsolete live session (`SRQ-RAT-212`, `SRQ-RAT-218`).
 * Mirrors `DEAD_SESSION_STALE_SIGNALS` in `src/ui/requests-types.ts`.
 * `idle-over-24h` alone stays in active attention so a live running session waiting overnight stays visible.
 */
export const DEAD_SESSION_STALE_SIGNALS: ReadonlySet<string> = new Set([
  "process-not-running",
  "linked-task-closed",
  "linked-task-reclaimed",
  "worktree-missing",
])

/** Return true when a live request carries at least one dead-session stale triage signal. */
export function isStaleDeadLiveRequest(req: Pick<LiveRequestItem, "staleSignals">): boolean {
  return Boolean(req.staleSignals?.some((sig) => DEAD_SESSION_STALE_SIGNALS.has(sig)))
}

function compareLiveAttentionRecency(nowMs: number): (a: LiveRequestItem, b: LiveRequestItem) => number {
  return (a, b) => {
    const aFresh = Number.isFinite(Date.parse(a.updatedAt)) && nowMs - Date.parse(a.updatedAt) < ACTIVE_LIVE_WINDOW_MS ? 0 : 1
    const bFresh = Number.isFinite(Date.parse(b.updatedAt)) && nowMs - Date.parse(b.updatedAt) < ACTIVE_LIVE_WINDOW_MS ? 0 : 1
    if (aFresh !== bFresh) return aFresh - bFresh
    return b.updatedAt.localeCompare(a.updatedAt)
  }
}

/** Partition waiting live requests into active attention (expanded) and dead/stale requests (folded). */
export function partitionOverviewLiveRequests(
  liveRequests: readonly LiveRequestItem[],
  nowMs: number,
): { readonly active: readonly LiveRequestItem[]; readonly stale: readonly LiveRequestItem[] } {
  const waiting = liveRequests.filter((req) => req.needsAttention).sort(compareLiveAttentionRecency(nowMs))
  const active: LiveRequestItem[] = []
  const stale: LiveRequestItem[] = []
  for (const req of waiting) {
    if (isStaleDeadLiveRequest(req)) stale.push(req)
    else active.push(req)
  }
  return { active, stale }
}

function summarizeStaleSignalsHint(requests: readonly LiveRequestItem[]): string {
  const reasons: string[] = []
  const has = (sig: string): boolean => requests.some((r) => r.staleSignals?.includes(sig))
  if (has("process-not-running")) reasons.push("process stopped")
  if (has("linked-task-closed")) reasons.push("task closed")
  if (has("linked-task-reclaimed")) reasons.push("task reclaimed")
  if (has("worktree-missing")) reasons.push("worktree gone")
  if (reasons.length === 0) return "Dead or obsolete sessions folded out of urgent attention"
  return reasons.join(" · ")
}

function showFoldError(box: HTMLElement, fold: HTMLDetailsElement, detail: string): void {
  box.replaceChildren()
  const wrap = el("div")
  wrap.appendChild(el("strong", "lc-explain-label", "Could not dismiss stale request"))
  wrap.appendChild(el("p", "note-body", detail))
  box.appendChild(wrap)
  box.hidden = false
  fold.open = true
}

/**
 * Render the collapsed sibling `Stale / not running` `lc-fold-card` for dead/obsolete live requests
 * in `Overview` `Needs you now` (`SRQ-RAT-212`, `SRQ-RAT-214`, `SRQ-RAT-218`).
 */
export function renderStaleRequestsFold(input: {
  readonly staleRequests: readonly LiveRequestItem[]
  readonly nowMs: number
  readonly callbacks: OverviewNeedsCallbacks
}): HTMLDetailsElement {
  const { staleRequests, nowMs, callbacks } = input
  const fold = el("details", "lc-fold-card overview-stale-fold lc-attn-quiet")
  fold.dataset.overviewStaleFold = "1"
  fold.dataset.staleCount = String(staleRequests.length)
  fold.setAttribute("aria-label", "Stale or not-running live requests")
  fold.open = false

  const body = el("div", "lc-fold-card-body overview-panel-body")
  const errorBox = el("div", "lc-explain-box")
  errorBox.dataset.tone = "bad"
  errorBox.dataset.staleDismissError = "1"
  errorBox.setAttribute("role", "alert")
  errorBox.hidden = true
  body.appendChild(errorBox)

  const summary = el("summary", "overview-stale-summary")
  const summaryMain = el("span", "chip-row overview-stale-summary-main")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = "warn"
  summaryMain.appendChild(dot)
  summaryMain.appendChild(el("strong", "", "Stale / not running"))
  const countEl = el("span", "lc-count", String(staleRequests.length))
  countEl.dataset.tone = "warn"
  summaryMain.appendChild(countEl)
  summaryMain.appendChild(el("span", "lc-small-print", summarizeStaleSignalsHint(staleRequests)))
  summary.appendChild(summaryMain)

  const defaultDismissLabel = `Dismiss stale (${staleRequests.length})`
  const dismissAllBtn = el("button", "lc-button lc-button-small overview-stale-dismiss-btn", defaultDismissLabel)
  dismissAllBtn.type = "button"
  dismissAllBtn.dataset.action = "dismiss-stale-requests"
  dismissAllBtn.title = `Mark all ${staleRequests.length} stale/not-running request${staleRequests.length === 1 ? "" : "s"} superseded`
  let bulkBusy = false
  dismissAllBtn.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter" || evt.key === " ") evt.stopPropagation()
  })
  dismissAllBtn.addEventListener("click", (evt) => {
    evt.preventDefault()
    evt.stopPropagation()
    if (bulkBusy || !callbacks.onDismissStaleRequests) return
    bulkBusy = true
    errorBox.hidden = true
    dismissAllBtn.disabled = true
    dismissAllBtn.textContent = "Dismissing…"
    const maybePromise = callbacks.onDismissStaleRequests(staleRequests)
    void Promise.resolve(maybePromise)
      .then((res: OverviewStaleActionResult | void) => {
        if (res && !res.ok) {
          bulkBusy = false
          dismissAllBtn.disabled = false
          dismissAllBtn.textContent = defaultDismissLabel
          showFoldError(errorBox, fold, res.detail ?? "Bulk dismiss failed.")
        }
      })
      .catch((err: unknown) => {
        bulkBusy = false
        dismissAllBtn.disabled = false
        dismissAllBtn.textContent = defaultDismissLabel
        showFoldError(errorBox, fold, err instanceof Error ? err.message : String(err))
      })
  })
  summary.appendChild(dismissAllBtn)
  fold.appendChild(summary)

  const list = el("ul", "lc-row-list overview-action-list")
  for (const req of staleRequests) {
    const li = el("li", "overview-action-item is-compact")
    li.dataset.attentionKind = "live-stale"
    li.dataset.requestId = req.id

    const main = el("div", "overview-item-main")
    const meta = el("div", "chip-row")
    meta.appendChild(phaseBadgeForLive(req))
    appendLiveRequestContextChips(meta, req, 4)
    if (req.ide) meta.appendChild(makeMetaChip(req.ide, "accent"))
    if (req.repoName) meta.appendChild(makeMetaChip(req.repoName))
    const activityIso = req.triage?.lastActivityAt ?? req.updatedAt
    meta.appendChild(el("span", "lc-small-print", formatRelativeTime(activityIso, nowMs)))
    main.appendChild(meta)

    const titleBtn = el("button", "lc-text-button overview-item-title", req.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => callbacks.onSelectLiveRequest(req))
    main.appendChild(titleBtn)

    const snippet = snippetForLiveAttention(req)
    if (snippet) main.appendChild(el("p", "lc-small-print overview-snippet", snippet))
    const contextLine = buildLiveContextSummaryLine(req, nowMs)
    if (contextLine) {
      const ctxEl = el("p", "lc-small-print decision-context-line", contextLine)
      ctxEl.dataset.liveContextSummary = req.id
      main.appendChild(ctxEl)
    }
    li.appendChild(main)

    const actions = el("div", "overview-row-actions")
    const inspectBtn = el("button", "lc-button lc-button-small", "Inspect")
    inspectBtn.type = "button"
    inspectBtn.dataset.action = "stale-inspect"
    inspectBtn.addEventListener("click", () => callbacks.onSelectLiveRequest(req))
    actions.appendChild(inspectBtn)

    const dismissOneBtn = el("button", "lc-button lc-button-small", "Dismiss")
    dismissOneBtn.type = "button"
    dismissOneBtn.dataset.action = "stale-dismiss-one"
    let oneBusy = false
    dismissOneBtn.addEventListener("click", () => {
      if (oneBusy || !callbacks.onDismissLiveRequest) return
      oneBusy = true
      errorBox.hidden = true
      dismissOneBtn.disabled = true
      dismissOneBtn.textContent = "Dismissing…"
      const maybePromise = callbacks.onDismissLiveRequest(req)
      void Promise.resolve(maybePromise)
        .then((res: OverviewStaleActionResult | void) => {
          if (res && !res.ok) {
            oneBusy = false
            dismissOneBtn.disabled = false
            dismissOneBtn.textContent = "Dismiss"
            showFoldError(errorBox, fold, res.detail ?? "Dismiss failed.")
          }
        })
        .catch((err: unknown) => {
          oneBusy = false
          dismissOneBtn.disabled = false
          dismissOneBtn.textContent = "Dismiss"
          showFoldError(errorBox, fold, err instanceof Error ? err.message : String(err))
        })
    })
    actions.appendChild(dismissOneBtn)
    li.appendChild(actions)
    list.appendChild(li)
  }

  body.appendChild(list)
  fold.appendChild(body)
  return fold
}
