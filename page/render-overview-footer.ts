import type { OverviewCallbacks, OverviewRenderInput } from "./render-overview.js"
import { el, formatPercent } from "./element.js"

/** Render the quiet Tier 3 cockpit footer strip at the bottom of Overview. */
export function renderOverviewFooter(
  input: OverviewRenderInput,
  callbacks: OverviewCallbacks,
): HTMLElement {
  const counts = input.overview?.counts
  const footer = el("section", "overview-footer lc-attn-quiet")
  footer.dataset.overviewSection = "footer"
  footer.setAttribute("aria-label", "More cockpit queues")

  const jumps = el("div", "chip-row")
  if (counts) {
    const waitingBtn = el("button", "lc-text-button", `Waiting (${counts.byEffectiveStatus.waiting})`)
    waitingBtn.type = "button"
    waitingBtn.addEventListener("click", () => callbacks.onOpenTasksFilter("waiting"))
    jumps.appendChild(waitingBtn)

    const backlogBtn = el("button", "lc-text-button", `Backlog (${counts.byEffectiveStatus.backlog})`)
    backlogBtn.type = "button"
    backlogBtn.addEventListener("click", () => callbacks.onOpenTasksFilter("backlog"))
    jumps.appendChild(backlogBtn)

    const plannedBtn = el("button", "lc-text-button", "Planned")
    plannedBtn.type = "button"
    plannedBtn.addEventListener("click", () => callbacks.onSwitchView("planned"))
    jumps.appendChild(plannedBtn)

    const closedBtn = el("button", "lc-text-button", `Closed (${counts.terminal})`)
    closedBtn.type = "button"
    closedBtn.addEventListener("click", () => callbacks.onSwitchView("closed"))
    jumps.appendChild(closedBtn)
  }
  footer.appendChild(jumps)

  const topRec = input.quotapus?.state === "online" ? input.quotapus.recommended[0] : undefined
  if (topRec) {
    const poolSuffix = topRec.pool && topRec.pool !== "general" ? ` · ${topRec.pool}` : ""
    const qBtn = el(
      "button",
      "lc-text-button",
      `Quotapus: ${topRec.label}${poolSuffix} (${formatPercent(topRec.usableShareLeft)} left)`,
    )
    qBtn.type = "button"
    qBtn.addEventListener("click", callbacks.onOpenQuotapus)
    footer.appendChild(qBtn)
  }
  return footer
}
