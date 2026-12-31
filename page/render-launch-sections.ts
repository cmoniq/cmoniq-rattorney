import { el, formatPercent, makeLoadingState, makeMetaChip } from "./element.js"
import type { LaunchComposerState, TaskLaunchController } from "./ide-launch.js"
import { collectQueuedLaunchWarnings } from "./launch-prompt.js"
import type {
  LaunchIdeDetailedInfo,
  LaunchIdeId,
  LaunchQuotaExclusion,
  LaunchQuotaFitProvider,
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
): { rec?: LaunchQuotaRecommendation; excl?: LaunchQuotaExclusion; fit?: LaunchQuotaFitProvider } {
  const rec = state.options?.quotapus.recommended.find((r) => r.ide === ideId)
  const excl = state.options?.quotapus.excluded.find((e) => e.ide === ideId)
  const fitMatches = (state.options?.quotapus.fit?.providers ?? []).filter((p) => p.ide === ideId)
  const fit = fitMatches.find((p) => p.canFinish) ?? fitMatches[0]
  return { ...(rec ? { rec } : {}), ...(excl ? { excl } : {}), ...(fit ? { fit } : {}) }
}

/** Build a compact per-provider task-fit chip for an IDE card when pre-start fit was evaluated. */
export function makeIdeFitChip(state: LaunchComposerState, ideId: LaunchIdeId): HTMLElement | undefined {
  const fit = quotaForIde(state, ideId).fit
  if (!fit) return undefined
  if (fit.canFinish) return makeMetaChip("Fits task", "good")
  return makeMetaChip(fit.verdict === "refuse_fit" ? "Won't fit" : "Fit unknown", fit.verdict === "refuse_fit" ? "bad" : "warn")
}

/** Build a distinct display label for a Quotapus recommendation, adding `pool` when non-generic or duplicated. */
export function formatQuotaRecommendationLabel(
  rec: LaunchQuotaRecommendation,
  allRecommended: readonly LaunchQuotaRecommendation[],
): string {
  const duplicateLabel = allRecommended.filter((other) => other.label === rec.label).length > 1
  const pool = rec.pool.trim()
  if (pool && (duplicateLabel || pool.toLowerCase() !== "general")) {
    return `${rec.label} · ${pool}`
  }
  return rec.label
}

/** Format explicit window-labeled quota room for an IDE card (never ambiguous `% left`). */
export function formatIdeQuotaWindowLabel(rec: LaunchQuotaRecommendation): string {
  const parts: string[] = []
  if (rec.weekShareLeft !== undefined) parts.push(`Wk ${formatPercent(rec.weekShareLeft)}`)
  if (rec.fiveHourShareLeft !== undefined) parts.push(`5h ${formatPercent(rec.fiveHourShareLeft)}`)
  if (parts.length > 0) return parts.join(" · ")
  return `Room ${formatPercent(rec.usableShareLeft)}`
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
  if (uniqueProjects.size > 1 && state.target === "interactive") {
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
        "No tasks selected yet. Click \"Launch\" or \"+ Queue\" on one or more task cards to start an interactive or supervisor run.",
      ),
    )
    section.appendChild(empty)
    return section
  }

  const allWarnings = collectQueuedLaunchWarnings(state.selectedTasks, controller.getLocalHost())
  // Supervisor dispatch resolves human-handoff/backlog/blocked/host-mismatch via handoff+open;
  // interactive launch resolves human-handoff when `hand-back` is chosen. Keep every applicable warning visible.
  const visibleWarnings =
    state.target === "supervisor"
      ? allWarnings.filter(
          (w) => w.kind === "vetoed" || w.kind === "claimed" || w.kind === "predecessors",
        )
      : allWarnings

  const warningsByTask = new Map<string, LaunchTaskWarning[]>()
  for (const warning of visibleWarnings) {
    const bucket = warningsByTask.get(warning.taskId)
    if (bucket) bucket.push(warning)
    else warningsByTask.set(warning.taskId, [warning])
  }

  const list = el("ol", "composer-task-list")
  state.selectedTasks.forEach((task, idx) => {
    const li = el("li", "lc-card is-compact composer-task-item")
    const main = el("div", "composer-task-main")
    const meta = el("div", "chip-row")
    if (count > 1) meta.appendChild(el("span", "lc-count", `#${idx + 1}`))
    meta.appendChild(el("span", "lc-mono", task.shortId))
    const proj = el("span", "lc-kind-badge is-quiet", task.project)
    proj.dataset.kind = "system"
    meta.appendChild(proj)
    if (task.handoff?.to === "human") meta.appendChild(makeMetaChip("Needs human", "bad"))
    else if (task.batchModel) meta.appendChild(makeMetaChip(task.batchModel, "accent", "Batch"))
    for (const warning of warningsByTask.get(task.id) ?? []) {
      if (warning.kind === "human-handoff") continue
      meta.appendChild(makeMetaChip(warning.chipLabel, warning.tone))
    }
    main.appendChild(meta)
    main.appendChild(el("div", "lc-row-name", task.title))
    if (task.handoff?.summary) {
      main.appendChild(el("p", "lc-small-print composer-empty-note", `Handoff: ${task.handoff.summary}`))
    }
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

  // Suppress repeating the verbose human-handoff warning prose when the interactive Human Handover
  // resolution bar right underneath handles it directly; keep host-mismatch, veto, claimed, etc.
  const proseWarnings = visibleWarnings.filter(
    (w) => !(state.target === "interactive" && w.kind === "human-handoff" && state.handoverResolution === "hand-back"),
  )
  if (proseWarnings.length > 0) {
    const warnCard = el("div", "lc-card is-compact")
    warnCard.dataset.tone = proseWarnings.some((warning) => warning.tone === "bad") ? "bad" : "warn"
    warnCard.dataset.launchWarnings = "true"
    const warnHead = el("div", "drawer-section-head")
    warnHead.appendChild(
      el("strong", "", `Pre-launch warning${proseWarnings.length === 1 ? "" : "s"} (${proseWarnings.length})`),
    )
    warnCard.appendChild(warnHead)
    for (const warning of proseWarnings) {
      warnCard.appendChild(el("p", "lc-small-print composer-empty-note", warning.message))
    }
    section.appendChild(warnCard)
  }

  return section
}

/** Render a compact horizontal Quotapus recommendation strip with distinct pool labels so IDE options stay above the fold. */
export function renderQuotapusSection(
  state: LaunchComposerState,
  controller: TaskLaunchController,
  onOpenQuotapus?: () => void,
): HTMLElement {
  const section = el("section", "composer-section")
  const head = el("div", "drawer-section-head")
  const titleRow = el("div", "chip-row")
  titleRow.appendChild(el("h3", "lc-group-label", "Quotapus Advice"))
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
  const refreshBtn = el("button", "lc-text-button", "Refresh")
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
  if (state.optionsLoading || !q) {
    section.appendChild(makeLoadingState("Loading IDE models and quotapus recommendations…", true))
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
    const ideObj = rec.ide ? state.options?.ides.find((i) => i.id === rec.ide) : undefined
    const card = el("button", "lc-card is-compact composer-quota-card")
    card.type = "button"
    card.disabled = !ideObj?.available
    if (rec.rank === 1) card.dataset.tone = toneForPace(rec.paceStatus) ?? "good"
    const distinctLabel = formatQuotaRecommendationLabel(rec, q.recommended)
    const resetHints = [
      rec.weekResetHours ? `Wk reset ${formatResetShort(rec.weekResetHours)}` : "",
      rec.fiveHourResetHours ? `5h reset ${formatResetShort(rec.fiveHourResetHours)}` : "",
    ].filter(Boolean)
    card.title = [
      `#${rec.rank} ${distinctLabel}`,
      rec.suggestedModel ? `Model: ${rec.suggestedModel}` : "",
      ...resetHints,
      rec.burnReason ?? rec.reason,
    ]
      .filter(Boolean)
      .join(" · ")
    if (rec.ide) {
      card.addEventListener("click", () => controller.applyRecommendation(rec.ide!, rec.suggestedModel))
    }

    const top = el("div", "composer-quota-top")
    const labels = el("div", "chip-row")
    labels.appendChild(el("span", "lc-count", `#${rec.rank}`))
    labels.appendChild(el("strong", "composer-quota-label", distinctLabel))
    top.appendChild(labels)
    if (rec.paceStatus) {
      top.appendChild(makeMetaChip(rec.paceStatus.replace("_", " "), toneForPace(rec.paceStatus)))
    }
    card.appendChild(top)

    const metrics: string[] = []
    if (rec.weekShareLeft !== undefined) metrics.push(`Wk ${formatPercent(rec.weekShareLeft)}`)
    if (rec.fiveHourShareLeft !== undefined) metrics.push(`5h ${formatPercent(rec.fiveHourShareLeft)}`)
    if (ideObj) metrics.push(`→ ${ideObj.shortLabel}`)
    card.appendChild(el("span", "lc-small-print composer-quota-metrics", metrics.join(" · ")))
    strip.appendChild(card)
  }

  if (q.recommended.length === 0) {
    const card = el("div", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print composer-empty-note", "No active coding subscription pools currently ranked by quotapus."))
    strip.appendChild(card)
  }
  section.appendChild(strip)

  const selectedQuota = quotaForIde(state, state.ide)
  const fitSummary = q.fit?.state === "evaluated" ? q.fit : undefined
  if (fitSummary && ((selectedQuota.fit && !selectedQuota.fit.canFinish) || (!selectedQuota.fit && !fitSummary.canFinish))) {
    const providerFit = selectedQuota.fit
    const isHard = (providerFit?.verdict ?? fitSummary.verdict) === "refuse_fit"
    const warn = el("div", "lc-card is-compact")
    warn.dataset.tone = isHard ? "bad" : "warn"
    warn.dataset.quotaFitWarning = "true"
    const msg = providerFit
      ? `${providerFit.label} cannot finish this task (${providerFit.verdict.replace("_", " ")}): ${providerFit.reason}`
      : `No provider confirmed to finish this task: ${fitSummary.reason}`
    warn.appendChild(el("p", "lc-small-print composer-empty-note", msg))
    const alts = fitSummary.recommendedAlternatives.filter(
      (alt) => alt.canFinish && alt.ide && alt.ide !== state.ide && state.options?.ides.some((i) => i.id === alt.ide && i.available),
    )
    if (alts.length > 0) {
      const altRow = el("div", "chip-row")
      altRow.appendChild(el("span", "lc-small-print", "Fitting alternatives:"))
      for (const alt of alts) {
        const label = alt.pool ? `${alt.label} · ${alt.pool}` : alt.label
        const switchBtn = el("button", "lc-button lc-button-small", `Use ${label}`)
        switchBtn.type = "button"
        switchBtn.dataset.fitAlternative = alt.subscription
        switchBtn.addEventListener("click", () => controller.applyRecommendation(alt.ide!, alt.suggestedModel))
        altRow.appendChild(switchBtn)
      }
      warn.appendChild(altRow)
    }
    section.appendChild(warn)
  } else if (selectedQuota.excl) {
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
