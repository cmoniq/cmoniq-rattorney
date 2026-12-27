import { el, makeMetaChip } from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import { toQueuedTask, type TaskLaunchController } from "./ide-launch.js"
import { collectQueuedLaunchWarnings } from "./launch-prompt.js"
import type { TaskDetail, TaskOverviewItem } from "./types.js"

/**
 * Render a deliberate Step-1 task selection toggle on ticket cards and table rows.
 * Replaces direct single-click IDE buttons so tasks are selected first and launched from the composer.
 */
export function renderTaskSelectToggle(
  task: TaskOverviewItem,
  controller: TaskLaunchController | undefined,
  variant: "card" | "table",
): HTMLElement | undefined {
  const info = controller?.getLauncher()
  if (!controller || !info || !info.enabled) return undefined

  const idx = controller.selectionIndex(task.id)
  const selected = idx >= 0
  const label = selected
    ? variant === "table"
      ? `#${idx + 1}`
      : `Selected (#${idx + 1})`
    : variant === "table"
      ? "+"
      : "Select to launch"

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
  btn.title = selected
    ? `Queued #${idx + 1} for launch — click to remove`
    : "Add task to Launch Composer (combine 1 or more tasks)"
  btn.addEventListener("click", (event) => {
    event.stopPropagation()
    controller.toggleTask(toQueuedTask(task))
  })

  if (variant === "table") return btn

  const row = el("div", "ticket-launch-row")
  row.appendChild(btn)
  if (selected) {
    const composeBtn = el("button", "lc-text-button launch-compose-inline", "Configure & Launch →")
    composeBtn.type = "button"
    composeBtn.addEventListener("click", (event) => {
      event.stopPropagation()
      controller.openComposer()
    })
    row.appendChild(composeBtn)
  }
  return row
}

/** Render the Step-1 / Step-2 launch actions at the top of the task detail drawer for active tasks. */
export function renderDrawerLaunchSection(
  task: TaskDetail,
  controller: TaskLaunchController | undefined,
): HTMLElement | undefined {
  if (isTerminalTaskStatus(task.status)) return undefined
  const info = controller?.getLauncher()
  if (!controller || !info || !info.enabled) return undefined

  const section = el("section", "drawer-section")
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", "Launch Session"))
  const worktreeHint = task.claim?.worktree ?? task.delivery?.worktree ?? task.worktree
  const queued = toQueuedTask(task)
  const warnings = collectQueuedLaunchWarnings([queued])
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

  const toggleBtn = el(
    "button",
    "lc-choice-pill launch-select-btn",
    selected ? `Queued #${idx + 1} (Remove)` : "Add to launch queue",
  )
  toggleBtn.type = "button"
  toggleBtn.setAttribute("aria-pressed", String(selected))
  toggleBtn.addEventListener("click", () => controller.toggleTask(queued))
  row.appendChild(toggleBtn)

  const openBtn = el(
    "button",
    "lc-button lc-button-small lc-button-primary",
    selected ? "Open Launch Composer" : "Configure & Launch…",
  )
  openBtn.type = "button"
  openBtn.addEventListener("click", () => controller.openComposer(queued))
  row.appendChild(openBtn)

  card.appendChild(row)
  for (const warning of warnings) {
    card.appendChild(el("p", "lc-small-print launch-hint", warning.message))
  }
  const hint = info.terminal
    ? `Select one or more tasks, then pick IDE, model, quotapus recommendation, and options in the Launch Composer (${info.terminal}).`
    : "No supported terminal emulator was detected on PATH."
  card.appendChild(el("p", "lc-small-print launch-hint", hint))
  section.appendChild(card)
  return section
}
