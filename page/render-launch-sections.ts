import { el, formatPercent, makeMetaChip } from "./element.js"
import type { LaunchComposerState, TaskLaunchController } from "./ide-launch.js"
import { collectQueuedLaunchWarnings } from "./launch-prompt.js"
import type {
  LaunchIdeDetailedInfo,
  LaunchIdeId,
  LaunchQuotaExclusion,
  LaunchQuotaRecommendation,
  LaunchTaskWarning,
} from "./launch-types.js"

export function toneForPace(paceStatus: string | undefined): "good" | "warn" | "bad" | "accent" | undefined {
  switch (paceStatus) {
    case "underburning":
      return "good"
    case "on_pace":
      return "accent"
    case "overburning":
      return "warn"
    case "exhausted":
      return "bad"
    default:
      return undefined
  }
}

function formatResetShort(hours: number | undefined): string {
  if (hours === undefined || !Number.isFinite(hours) || hours <= 0) return ""
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    const rem = Math.round(hours % 24)
    return `${days}d ${rem}h`
  }
  const wholeH = Math.floor(hours)
  const mins = Math.round((hours - wholeH) * 60)
  return wholeH > 0 ? `${wholeH}h ${mins}m` : `${mins}m`
}

export function activeIdeInfo(state: LaunchComposerState): LaunchIdeDetailedInfo | undefined {
  return state.options?.ides.find((entry) => entry.id === state.ide)
}

export function quotaForIde(
  state: LaunchComposerState,
  ideId: LaunchIdeId,
): { rec?: LaunchQuotaRecommendation; excl?: LaunchQuotaExclusion } {
  const rec = state.options?.quotapus.recommended.find((r) => r.ide === ideId)
  const excl = state.options?.quotapus.excluded.find((e) => e.ide === ideId)
  return { ...(rec ? { rec } : {}), ...(excl ? { excl } : {}) }
}

/** Render the ordered Selected / Combined Tasks section inside the Launch Composer. */
export function renderSelectedTasksSection(state: LaunchComposerState, controller: TaskLaunchController): HTMLElement {
  const section = el("section", "composer-section")
  const head = el("div", "drawer-section-head")
  const count = state.selectedTasks.length
  head.appendChild(
    el("h3", "lc-group-label", count > 1 ? `Combined Tasks (${count})` : `Selected Tasks (${count})`),
  )
  const uniqueProjects = new Set(state.selectedTasks.map((t) => t.project))
  if (uniqueProjects.size > 1) {
    head.appendChild(makeMetaChip("Multi-project · cwd from #1", "warn"))
  }
  if (count > 0) {
    const clearBtn = el("button", "lc-text-button", "Clear all")
    clearBtn.type = "button"
    clearBtn.addEventListener("click", () => controller.clearSelection())
    head.appendChild(clearBtn)
  }
  section.appendChild(head)

  if (count === 0) {
    const empty = el("div", "lc-card is-compact")
    empty.appendChild(
      el(
        "p",
        "lc-small-print composer-empty-note",
        "No tasks selected yet. Click \"Select to launch\" on one or more task cards (or table rows) to combine them here.",
      ),
    )
    section.appendChild(empty)
    return section
  }

  const warnings = collectQueuedLaunchWarnings(state.selectedTasks)
  const warningsByTask = new Map<string, LaunchTaskWarning[]>()
  for (const warning of warnings) {
    const bucket = warningsByTask.get(warning.taskId)
    if (bucket) bucket.push(warning)
    else warningsByTask.set(warning.taskId, [warning])
  }

  const list = el("ol", "composer-task-list")
  state.selectedTasks.forEach((task, idx) => {
    const li = el("li", "lc-card is-compact composer-task-item")
    const main = el("div", "composer-task-main")
    const meta = el("div", "chip-row")
    meta.appendChild(el("span", "lc-count", `#${idx + 1}`))
    meta.appendChild(el("span", "lc-mono", task.shortId))
    const proj = el("span", "lc-kind-badge is-quiet", task.project)
    proj.dataset.kind = "system"
    meta.appendChild(proj)
    if (task.batchModel) meta.appendChild(makeMetaChip(task.batchModel, "accent", "Batch"))
    for (const warning of warningsByTask.get(task.id) ?? []) {
      meta.appendChild(makeMetaChip(warning.chipLabel, warning.tone))
    }
    main.appendChild(meta)
    main.appendChild(el("div", "lc-row-name", task.title))
    li.appendChild(main)

    const controls = el("div", "chip-row")
    if (count > 1) {
      const up = el("button", "lc-button lc-button-small", "↑")
      up.type = "button"
      up.disabled = idx === 0
      up.setAttribute("aria-label", `Move ${task.shortId} up`)
      up.addEventListener("click", () => controller.moveTask(task.id, -1))
      controls.appendChild(up)

      const down = el("button", "lc-button lc-button-small", "↓")
      down.type = "button"
      down.disabled = idx === count - 1
      down.setAttribute("aria-label", `Move ${task.shortId} down`)
      down.addEventListener("click", () => controller.moveTask(task.id, 1))
      controls.appendChild(down)
    }
    const rm = el("button", "lc-button lc-button-small", "Remove")
    rm.type = "button"
    rm.addEventListener("click", () => controller.removeTask(task.id))
    controls.appendChild(rm)
    li.appendChild(controls)
    list.appendChild(li)
  })
  section.appendChild(list)

  if (warnings.length > 0) {
    const warnCard = el("div", "lc-card is-compact")
    warnCard.dataset.tone = warnings.some((warning) => warning.tone === "bad") ? "bad" : "warn"
    warnCard.dataset.launchWarnings = "true"
    const warnHead = el("div", "drawer-section-head")
    warnHead.appendChild(
      el("strong", "", `Pre-launch warning${warnings.length === 1 ? "" : "s"} (${warnings.length})`),
    )
    warnCard.appendChild(warnHead)
    for (const warning of warnings) {
      warnCard.appendChild(el("p", "lc-small-print composer-empty-note", warning.message))
    }
    section.appendChild(warnCard)
  }

  return section
}

/** Render the live quotapus quota, burn-pace, and subscription recommendation strip. */
export function renderQuotapusSection(
  state: LaunchComposerState,
  controller: TaskLaunchController,
  onOpenQuotapus?: () => void,
): HTMLElement {
  const section = el("section", "composer-section")
  const head = el("div", "drawer-section-head")
  const titleRow = el("div", "chip-row")
  titleRow.appendChild(el("h3", "lc-group-label", "Quotapus Quota & Advice"))
  if (state.optionsLoading) titleRow.appendChild(makeMetaChip("Refreshing…", "open"))
  else if (state.options?.quotapus.state === "online") titleRow.appendChild(makeMetaChip("Live", "good"))
  else if (state.options?.quotapus.state === "offline") titleRow.appendChild(makeMetaChip("Offline", "warn"))
  head.appendChild(titleRow)

  const actionsRow = el("div", "chip-row")
  if (onOpenQuotapus) {
    const advisorBtn = el("button", "lc-text-button", "Full advisor")
    advisorBtn.type = "button"
    advisorBtn.addEventListener("click", onOpenQuotapus)
    actionsRow.appendChild(advisorBtn)
  }
  const refreshBtn = el("button", "lc-text-button", "Refresh quota")
  refreshBtn.type = "button"
  refreshBtn.disabled = state.optionsLoading
  refreshBtn.addEventListener("click", () => void controller.refreshOptions(true))
  actionsRow.appendChild(refreshBtn)
  head.appendChild(actionsRow)
  section.appendChild(head)

  if (state.optionsError) {
    const errCard = el("div", "lc-card is-compact")
    errCard.dataset.tone = "warn"
    errCard.appendChild(el("p", "lc-small-print composer-empty-note", `Could not load launch options: ${state.optionsError}`))
    section.appendChild(errCard)
    return section
  }

  const q = state.options?.quotapus
  if (!q) {
    const card = el("div", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print composer-empty-note", "Loading IDE model catalogs and quotapus recommendations…"))
    section.appendChild(card)
    return section
  }

  if (q.state === "offline") {
    const card = el("div", "lc-card is-compact")
    card.appendChild(
      el(
        "p",
        "lc-small-print composer-empty-note",
        `quotapus unavailable (${q.reason ?? q.baseUrl}). Manual IDE and model selection remain available.`,
      ),
    )
    section.appendChild(card)
    return section
  }

  const strip = el("div", "composer-quota-strip")
  for (const rec of q.recommended) {
    const card = el("div", "lc-card is-compact composer-quota-card")
    if (rec.rank === 1) card.dataset.tone = toneForPace(rec.paceStatus) ?? "good"

    const top = el("div", "drawer-section-head")
    const labels = el("div", "chip-row")
    labels.appendChild(el("span", "lc-count", `#${rec.rank}`))
    labels.appendChild(el("strong", "", rec.label))
    if (rec.paceStatus) labels.appendChild(makeMetaChip(rec.paceStatus.replace("_", " "), toneForPace(rec.paceStatus)))
    top.appendChild(labels)

    if (rec.ide) {
      const ideObj = state.options?.ides.find((i) => i.id === rec.ide)
      const applyBtn = el("button", "lc-button lc-button-small", `Use ${ideObj?.shortLabel ?? rec.ide}`)
      applyBtn.type = "button"
      applyBtn.disabled = !ideObj?.available
      applyBtn.addEventListener("click", () => controller.applyRecommendation(rec.ide!, rec.suggestedModel))
      top.appendChild(applyBtn)
    }
    card.appendChild(top)

    const chips = el("div", "chip-row")
    if (rec.weekShareLeft !== undefined) {
      const rst = formatResetShort(rec.weekResetHours)
      chips.appendChild(makeMetaChip(`${formatPercent(rec.weekShareLeft)}${rst ? ` · ${rst}` : ""}`, undefined, "Week"))
    }
    if (rec.fiveHourShareLeft !== undefined) {
      const rst = formatResetShort(rec.fiveHourResetHours)
      chips.appendChild(
        makeMetaChip(
          `${formatPercent(rec.fiveHourShareLeft)}${rst ? ` · ${rst}` : ""}`,
          rec.fiveHourActive ? "accent" : undefined,
          "5h",
        ),
      )
    }
    if (rec.suggestedModel) chips.appendChild(makeMetaChip(rec.suggestedModel, "open", "Model"))
    card.appendChild(chips)
    if (rec.burnReason) card.appendChild(el("p", "lc-small-print composer-empty-note", rec.burnReason))
    strip.appendChild(card)
  }

  if (q.recommended.length === 0) {
    const card = el("div", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print composer-empty-note", "No active coding subscription pools currently ranked by quotapus."))
    strip.appendChild(card)
  }
  section.appendChild(strip)

  const selectedQuota = quotaForIde(state, state.ide)
  if (selectedQuota.excl) {
    const isHard = selectedQuota.excl.kind === "exhausted" || selectedQuota.excl.kind === "rate_limited"
    const warn = el("div", "lc-card is-compact")
    warn.dataset.tone = isHard ? "bad" : "warn"
    warn.appendChild(
      el(
        "p",
        "lc-small-print composer-empty-note",
        `${selectedQuota.excl.label} (${selectedQuota.excl.kind.replace("_", " ")}): ${selectedQuota.excl.reason}`,
      ),
    )
    section.appendChild(warn)
  }

  return section
}
