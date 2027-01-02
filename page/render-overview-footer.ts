import type { OverviewCallbacks, OverviewRenderInput } from "./render-overview.js"
import { el } from "./element.js"
import { makeStructureIcon } from "./structure-icons.js"

/** Render the quiet Tier 3 cockpit jump strip at the bottom of Overview (no duplicate Quotapus pill). */
export function renderOverviewFooter(
  input: OverviewRenderInput,
  callbacks: OverviewCallbacks,
): HTMLElement {
  const counts = input.overview?.counts
  const footer = el("section", "lc-cue-strip is-quiet overview-footer")
  footer.dataset.overviewSection = "footer"
  footer.setAttribute("aria-label", "Other cockpit views")

  const jumps = el("div", "chip-row")
  jumps.appendChild(el("span", "lc-group-label", "Other views:"))
  if (counts) {
    const waitingBtn = el("button", "lc-cue-item")
    waitingBtn.type = "button"
    waitingBtn.title = "Tasks deferred by schedule, quota window, or upstream dependencies"
    waitingBtn.appendChild(makeStructureIcon("queue"))
    waitingBtn.appendChild(el("span", "", `Scheduled / Waiting (${counts.byEffectiveStatus.waiting})`))
    waitingBtn.addEventListener("click", () => callbacks.onOpenTasksFilter("waiting"))
    jumps.appendChild(waitingBtn)

    const backlogBtn = el("button", "lc-cue-item")
    backlogBtn.type = "button"
    backlogBtn.title = "Unscheduled backlog tasks and wake-up ideas"
    backlogBtn.appendChild(makeStructureIcon("queue"))
    backlogBtn.appendChild(el("span", "", `Backlog (${counts.byEffectiveStatus.backlog})`))
    backlogBtn.addEventListener("click", () => callbacks.onOpenTasksFilter("backlog"))
    jumps.appendChild(backlogBtn)

    const plannedBtn = el("button", "lc-cue-item")
    plannedBtn.type = "button"
    plannedBtn.title = "Upcoming timed handoffs, wake-up triggers, and batch quota windows"
    plannedBtn.appendChild(makeStructureIcon("ready"))
    plannedBtn.appendChild(el("span", "", "Planned"))
    plannedBtn.addEventListener("click", () => callbacks.onSwitchView("planned"))
    jumps.appendChild(plannedBtn)

    const closedBtn = el("button", "lc-cue-item")
    closedBtn.type = "button"
    closedBtn.title = "Recently completed, declined, dropped, or superseded tasks"
    closedBtn.appendChild(makeStructureIcon("workers"))
    closedBtn.appendChild(el("span", "", `Closed (${counts.terminal})`))
    closedBtn.addEventListener("click", () => callbacks.onSwitchView("closed"))
    jumps.appendChild(closedBtn)
  }
  footer.appendChild(jumps)
  return footer
}
