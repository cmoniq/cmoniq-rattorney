import { el, makeMetaChip } from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import { toQueuedTask, type TaskLaunchController } from "./ide-launch.js"
import { collectQueuedLaunchWarnings } from "./launch-prompt.js"
import { getActiveDispatcher } from "./launch-types.js"
import type { TaskDetail, TaskOverviewItem } from "./types.js"

/**
 * Render card/table launch controls (`SRQ-RAT-213`):
 * - Vetoed cards keep inline launch controls suppressed so vetoes remain protected.
 * - Human-handoff cards expose a single `Hand back…` button opening the streamlined Composer.
 * - Ready/other active cards expose direct `Launch` + `+ Queue` multi-task toggle.
 */
export function renderTaskSelectToggle(
  task: TaskOverviewItem,
  controller: TaskLaunchController | undefined,
  variant: "card" | "table",
): HTMLElement | undefined {
  const info = controller?.getLauncher()
  if (!controller || !info || !info.enabled) return undefined

  if (variant === "card" && Boolean(task.veto)) {
    return undefined
  }

  if (variant === "card" && task.holdReasons.includes("human-handoff")) {
    const row = el("div", "ticket-launch-row")
    const handBackBtn = el("button", "lc-button lc-button-small launch-select-btn", "Hand back…")
    handBackBtn.type = "button"
    handBackBtn.dataset.action = "card-hand-back"
    handBackBtn.setAttribute("aria-label", `Resolve human handoff and launch ${task.shortId}`)
    handBackBtn.addEventListener("click", (event) => {
      event.stopPropagation()
      controller.openComposer(toQueuedTask(task), { replaceSelection: true })
    })
    row.appendChild(handBackBtn)
    return row
  }

  const idx = controller.selectionIndex(task.id)
  const selected = idx >= 0

  if (variant === "table") {
    const label = selected ? `#${idx + 1}` : "+"
    const btn = el("button", "lc-choice-pill launch-select-btn", label)
    btn.type = "button"
    btn.dataset.taskSelect = task.id
    btn.setAttribute("aria-pressed", String(selected))
    btn.setAttribute(
      "aria-label",
      selected
        ? `Remove ${task.shortId} from launch queue (position ${idx + 1})`
        : `Select ${task.shortId} for launch`,
    )
    btn.addEventListener("click", (event) => {
      event.stopPropagation()
      controller.toggleTask(toQueuedTask(task))
    })
    return btn
  }

  const row = el("div", "ticket-launch-row")
  const launchBtn = el("button", "lc-button lc-button-small launch-select-btn", "Launch")
  launchBtn.type = "button"
  launchBtn.dataset.action = "card-launch"
  launchBtn.setAttribute("aria-label", `Launch ${task.shortId}`)
  launchBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    const replace = !selected && controller.getState().selectedTasks.length === 0
    controller.openComposer(toQueuedTask(task), { replaceSelection: replace })
  })
  row.appendChild(launchBtn)

  const queueBtn = el("button", "lc-choice-pill launch-select-btn", selected ? `Queued #${idx + 1}` : "+ Queue")
  queueBtn.type = "button"
  queueBtn.dataset.taskSelect = task.id
  queueBtn.setAttribute("aria-pressed", String(selected))
  queueBtn.setAttribute(
    "aria-label",
    selected
      ? `Remove ${task.shortId} from launch queue (position ${idx + 1})`
      : `Add ${task.shortId} to launch queue`,
  )
  queueBtn.title = selected
    ? `Queued #${idx + 1} for combined launch — click to remove`
    : "Queue task to combine multiple tasks in one session"
  queueBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    controller.toggleTask(toQueuedTask(task))
  })
  row.appendChild(queueBtn)

  return row
}

/** Render interactive (and optional configured dispatcher) launch controls in the task detail drawer. */
export function renderDrawerLaunchSection(
  task: TaskDetail,
  controller: TaskLaunchController | undefined,
): HTMLElement | undefined {
  if (isTerminalTaskStatus(task.status)) return undefined
  if (task.handoff?.to === "human") return undefined
  const info = controller?.getLauncher()
  if (!controller || !info || !info.enabled) return undefined

  const section = el("section", "drawer-section")
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", "Start Work"))
  const worktreeHint = task.claim?.worktree ?? task.delivery?.worktree ?? task.worktree
  const queued = toQueuedTask(task)
  const warnings = collectQueuedLaunchWarnings([queued], controller.getLocalHost())
  const headChips = el("div", "chip-row")
  headChips.appendChild(makeMetaChip(worktreeHint ? "Worktree" : "Project repo", worktreeHint ? "accent" : "open"))
  for (const warning of warnings) {
    headChips.appendChild(makeMetaChip(warning.chipLabel, warning.tone))
  }
  head.appendChild(headChips)
  section.appendChild(head)

  const card = el("div", "lc-card is-compact")
  if (warnings.length > 0) {
    card.dataset.tone = warnings.some((warning) => warning.tone === "bad") ? "bad" : "warn"
  }
  const row = el("div", "chip-row launch-row")
  const idx = controller.selectionIndex(task.id)
  const selected = idx >= 0
  const demoteLaunchCta = warnings.some((warning) => warning.kind === "vetoed" || warning.kind === "claimed")

  const interactiveBtn = el(
    "button",
    demoteLaunchCta ? "lc-button lc-button-small" : "lc-button lc-button-small lc-button-primary",
    "Launch interactive…",
  )
  interactiveBtn.type = "button"
  interactiveBtn.addEventListener("click", () =>
    controller.openComposer(queued, { target: "interactive", replaceSelection: !selected && controller.getState().selectedTasks.length === 0 }),
  )
  row.appendChild(interactiveBtn)

  const dispatcher = getActiveDispatcher(info)
  if (dispatcher) {
    const dispatcherBtn = el("button", "lc-button lc-button-small", `Send to ${dispatcher.label}…`)
    dispatcherBtn.type = "button"
    dispatcherBtn.dataset.action = "drawer-launch-dispatcher"
    dispatcherBtn.addEventListener("click", () =>
      controller.openComposer(queued, { target: "supervisor", replaceSelection: !selected && controller.getState().selectedTasks.length === 0 }),
    )
    row.appendChild(dispatcherBtn)
  }

  const toggleBtn = el(
    "button",
    "lc-choice-pill launch-select-btn",
    selected ? `Queued #${idx + 1}` : "+ Queue",
  )
  toggleBtn.type = "button"
  toggleBtn.setAttribute("aria-pressed", String(selected))
  toggleBtn.addEventListener("click", () => controller.toggleTask(queued))
  row.appendChild(toggleBtn)

  card.appendChild(row)
  for (const warning of warnings) {
    card.appendChild(el("p", "lc-small-print launch-hint", warning.message))
  }
  section.appendChild(card)
  return section
}
