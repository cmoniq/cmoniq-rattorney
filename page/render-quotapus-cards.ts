import { el, formatPercent, makeTelemetryTag } from "./element.js"
import type { TaskLaunchController } from "./ide-launch.js"
import type { LaunchIdeId, LaunchQuotaExclusion, LaunchQuotaRecommendation } from "./launch-types.js"

const IDE_DISPLAY_NAMES: Readonly<Record<LaunchIdeId, string>> = {
  opencode: "OpenCode",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  codex: "Codex",
}

export function ideDisplayName(ide: LaunchIdeId | undefined): string {
  return ide ? (IDE_DISPLAY_NAMES[ide] ?? ide) : "IDE"
}

export function formatResetCountdown(hours: number | undefined): string {
  if (hours === undefined || !Number.isFinite(hours) || hours <= 0) return ""
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    const rem = Math.round(hours % 24)
    return rem > 0 ? `${days}d ${rem}h` : `${days}d`
  }
  const wholeH = Math.floor(hours)
  const mins = Math.round((hours - wholeH) * 60)
  return wholeH > 0 ? (mins > 0 ? `${wholeH}h ${mins}m` : `${wholeH}h`) : `${mins}m`
}

export function toneForShare(share: number): "good" | "warn" | "bad" {
  if (share <= 0.1) return "bad"
  if (share <= 0.25) return "warn"
  return "good"
}

function telemetryClassForPace(paceStatus: string | undefined, share: number): string {
  if (paceStatus === "exhausted" || share <= 0.05) return "st-drifted"
  if (paceStatus === "overburning") return "st-stale"
  if (paceStatus === "underburning") return "st-aligned"
  return "st-unimplemented"
}

function paceLabel(paceStatus: string | undefined): string {
  switch (paceStatus) {
    case "underburning":
      return "underburning"
    case "on_pace":
      return "on pace"
    case "overburning":
      return "overburning"
    case "exhausted":
      return "exhausted"
    default:
      return "ready"
  }
}

function formatRatePerHour(rate: number | undefined): string | undefined {
  if (rate === undefined || !Number.isFinite(rate)) return undefined
  return `${(rate * 100).toFixed(rate * 100 < 10 ? 2 : 1)}%/h`
}

function makeMeterTd(
  share: number | undefined,
  resetHours: number | undefined,
  idleText: string,
): HTMLTableCellElement {
  const td = el("td")
  const cell = el("div", "lc-quotapus-meter")
  const head = el("div", "lc-quotapus-meter-head")
  if (share === undefined) {
    head.appendChild(el("span", "lc-small-print", idleText))
    cell.appendChild(head)
    td.appendChild(cell)
    return td
  }

  head.appendChild(el("strong", "lc-mono", formatPercent(share)))
  const reset = formatResetCountdown(resetHours)
  head.appendChild(el("span", "lc-small-print lc-mono", reset || idleText))
  cell.appendChild(head)

  const bar = el("div", "lc-progress")
  bar.dataset.tone = toneForShare(share)
  const fill = el("span")
  const pct = share <= 0 ? 0 : Math.max(4, Math.min(100, Math.round(share * 100)))
  fill.style.inlineSize = `${pct}%`
  bar.appendChild(fill)
  cell.appendChild(bar)

  td.appendChild(cell)
  return td
}

/** Build a concise, structured forecast sentence for the top routing banner (no raw CLI string dumps). */
export function buildTopRecommendationSummary(rec: LaunchQuotaRecommendation): string {
  const weekPct = formatPercent(rec.weekShareLeft ?? rec.usableShareLeft)
  const weekReset = formatResetCountdown(rec.weekResetHours)
  const parts: string[] = [weekReset ? `${weekPct} weekly room left (resets in ${weekReset})` : `${weekPct} room left`]

  if (rec.projectedUnusedAtReset !== undefined && rec.projectedUnusedAtReset >= 0.05) {
    parts.push(`~${formatPercent(rec.projectedUnusedAtReset)} projected unused at reset`)
  } else if (rec.projectedDepletionHours !== undefined) {
    parts.push(`depletes in ~${formatResetCountdown(rec.projectedDepletionHours)}`)
  }

  const actual = formatRatePerHour(rec.burnRatePerHour)
  const target = formatRatePerHour(rec.weeklyPressurePerHour)
  if (actual && target) {
    parts.push(`pace ${actual} vs ${target} target`)
  }
  return parts.join(" · ")
}

function makePaceTd(rec: LaunchQuotaRecommendation): HTMLTableCellElement {
  const td = el("td")
  const cell = el("div", "lc-quotapus-pace")
  const tagRow = el("div", "lc-quotapus-chips")
  tagRow.appendChild(makeTelemetryTag(paceLabel(rec.paceStatus), telemetryClassForPace(rec.paceStatus, rec.usableShareLeft)))
  cell.appendChild(tagRow)

  if (rec.projectedUnusedAtReset !== undefined && rec.projectedUnusedAtReset >= 0.05) {
    cell.appendChild(el("span", "lc-small-print", `~${formatPercent(rec.projectedUnusedAtReset)} unused at reset`))
  } else if (rec.projectedDepletionHours !== undefined) {
    cell.appendChild(el("span", "lc-small-print", `Depletes in ~${formatResetCountdown(rec.projectedDepletionHours)}`))
  }

  const actual = formatRatePerHour(rec.burnRatePerHour)
  const target = formatRatePerHour(rec.weeklyPressurePerHour)
  if (actual && target) {
    cell.appendChild(el("span", "lc-small-print lc-mono", `${actual} / ${target}`))
  }
  td.appendChild(cell)
  return td
}

/** Render one unified Ligne Claire capacity ledger (`lc-panel` + `lc-table`) covering all active and exhausted pools. */
export function renderPoolsLedgerPanel(
  recommended: readonly LaunchQuotaRecommendation[],
  excluded: readonly LaunchQuotaExclusion[],
  launcher: TaskLaunchController,
  onClose: () => void,
): HTMLElement {
  const totalPools = recommended.length + excluded.length
  const panel = el("section", "lc-panel")
  const head = el("div", "lc-panel-head")
  const left = el("div", "lc-quotapus-chips")
  left.appendChild(el("h3", "", "Subscription Pools"))
  left.appendChild(el("span", "lc-count", String(totalPools)))
  head.appendChild(left)
  head.appendChild(el("span", "lc-small-print", "Ranked by weekly reset urgency"))
  panel.appendChild(head)

  const scroll = el("div", "lc-quotapus-ledger-scroll")
  const table = el("table", "lc-table")
  const thead = el("thead")
  const headerRow = el("tr")
  for (const col of ["Pool", "5h Burst", "Weekly", "Pace & Forecast", ""]) {
    const th = el("th", "", col)
    th.scope = "col"
    headerRow.appendChild(th)
  }
  thead.appendChild(headerRow)
  table.appendChild(thead)

  const tbody = el("tbody")

  recommended.forEach((rec, idx) => {
    const tr = el("tr")
    if (idx === 0) {
      tr.className = "lc-quotapus-row-top"
      tr.setAttribute("aria-current", "true")
    }

    const poolTd = el("td")
    const poolCell = el("div", "lc-quotapus-pool")
    const poolHead = el("div", "lc-quotapus-pool-head")
    poolHead.appendChild(el("span", "lc-count", `#${rec.rank}`))
    poolHead.appendChild(el("strong", "", rec.label))
    poolCell.appendChild(poolHead)
    const subParts = [rec.pool, rec.ide ? ideDisplayName(rec.ide) : ""].filter(Boolean).join(" · ")
    poolCell.appendChild(el("span", "lc-small-print lc-mono", subParts))
    poolTd.appendChild(poolCell)
    tr.appendChild(poolTd)

    tr.appendChild(makeMeterTd(rec.fiveHourShareLeft, rec.fiveHourResetHours, rec.fiveHourIdle ? "Idle" : "Ready"))
    tr.appendChild(makeMeterTd(rec.weekShareLeft ?? rec.usableShareLeft, rec.weekResetHours, "—"))
    tr.appendChild(makePaceTd(rec))

    const actionTd = el("td", "lc-quotapus-action")
    if (rec.ide) {
      const btn = el("button", "lc-button lc-button-small", "Launch")
      btn.type = "button"
      btn.title = `Open Launch Composer with ${ideDisplayName(rec.ide)}${rec.suggestedModel ? ` (${rec.suggestedModel})` : ""}`
      btn.addEventListener("click", () => {
        launcher.applyRecommendation(rec.ide!, rec.suggestedModel)
        onClose()
        launcher.openComposer()
      })
      actionTd.appendChild(btn)
    } else {
      actionTd.appendChild(el("span", "lc-small-print", "—"))
    }
    tr.appendChild(actionTd)
    tbody.appendChild(tr)
  })

  for (const excl of excluded) {
    const tr = el("tr")

    const poolTd = el("td")
    const poolCell = el("div", "lc-quotapus-pool")
    const poolHead = el("div", "lc-quotapus-pool-head")
    poolHead.appendChild(el("span", "lc-small-print lc-mono", "—"))
    poolHead.appendChild(el("strong", "", excl.label))
    poolCell.appendChild(poolHead)
    const subParts = [excl.pool ?? "", excl.ide ? ideDisplayName(excl.ide) : ""].filter(Boolean).join(" · ")
    if (subParts) poolCell.appendChild(el("span", "lc-small-print lc-mono", subParts))
    poolTd.appendChild(poolCell)
    tr.appendChild(poolTd)

    tr.appendChild(makeMeterTd(excl.fiveHourShareLeft, excl.fiveHourResetHours, "—"))
    tr.appendChild(makeMeterTd(excl.weekShareLeft, excl.weekResetHours, "—"))

    const paceTd = el("td")
    const paceCell = el("div", "lc-quotapus-pace")
    const tagRow = el("div", "lc-quotapus-chips")
    tagRow.appendChild(makeTelemetryTag(excl.kind.replace(/_/g, " "), "st-drifted"))
    paceCell.appendChild(tagRow)
    paceCell.appendChild(el("span", "lc-small-print", excl.reason))
    paceTd.appendChild(paceCell)
    tr.appendChild(paceTd)

    const actionTd = el("td", "lc-quotapus-action")
    actionTd.appendChild(el("span", "lc-small-print", "—"))
    tr.appendChild(actionTd)
    tbody.appendChild(tr)
  }

  table.appendChild(tbody)
  scroll.appendChild(table)
  panel.appendChild(scroll)
  return panel
}
