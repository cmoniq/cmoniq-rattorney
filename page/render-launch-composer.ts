import { el, formatPercent, makeMetaChip } from "./element.js"
import type { LaunchComposerState, TaskLaunchController } from "./ide-launch.js"
import type { LaunchEffort, LaunchMode } from "./launch-types.js"
import {
  activeIdeInfo,
  quotaForIde,
  renderQuotapusSection,
  renderSelectedTasksSection,
  toneForPace,
} from "./render-launch-sections.js"

export interface LaunchComposerElements {
  readonly topbarBtn: HTMLButtonElement
  readonly topbarCount: HTMLElement
  readonly dockBar: HTMLElement
  readonly backdrop: HTMLElement
  readonly sheet: HTMLElement
}

const CUSTOM_MODEL_SENTINEL = "__custom__"

const MODE_LABELS: Readonly<Record<LaunchMode, string>> = {
  default: "IDE default",
  "accept-edits": "Accept edits",
  auto: "Auto-approve",
  plan: "Plan / Read-only",
}

const EFFORT_LABELS: Readonly<Record<LaunchEffort, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
}

function renderDockBar(dock: HTMLElement, state: LaunchComposerState, controller: TaskLaunchController): void {
  const count = state.selectedTasks.length
  const visible = count > 0 && !state.composerOpen && state.launcher?.enabled !== false
  dock.hidden = !visible
  if (!visible) return

  dock.replaceChildren()
  const inner = el("div", "launch-dock-inner")

  const left = el("div", "launch-dock-tasks")
  left.appendChild(el("span", "lc-group-label", `Launch queue (${count})`))
  const chips = el("div", "chip-row")
  for (const task of state.selectedTasks) {
    const chip = el("span", "lc-item-chip is-compact launch-task-chip")
    chip.title = `${task.shortId} · ${task.project} · ${task.title}`
    chip.appendChild(el("strong", "lc-mono", task.shortId))
    chip.appendChild(
      el("span", "lc-item-chip-name launch-task-title", task.title.length > 32 ? `${task.title.slice(0, 31)}…` : task.title),
    )
    const rm = el("button", "lc-icon-button is-quiet", "×")
    rm.type = "button"
    rm.setAttribute("aria-label", `Remove ${task.shortId} from launch queue`)
    rm.addEventListener("click", () => controller.removeTask(task.id))
    chip.appendChild(rm)
    chips.appendChild(chip)
  }
  left.appendChild(chips)
  inner.appendChild(left)

  const right = el("div", "launch-dock-actions")
  const topRec = state.options?.quotapus.topSuggestion
  if (topRec) right.appendChild(makeMetaChip(`${topRec.label} advised`, "good", "quotapus"))

  const clearBtn = el("button", "lc-text-button", "Clear")
  clearBtn.type = "button"
  clearBtn.addEventListener("click", () => controller.clearSelection())
  right.appendChild(clearBtn)

  const openBtn = el(
    "button",
    "lc-button lc-button-small lc-button-primary",
    count === 1 ? "Configure & Launch (1)" : `Combine & Launch (${count})`,
  )
  openBtn.type = "button"
  openBtn.addEventListener("click", () => controller.openComposer())
  right.appendChild(openBtn)
  inner.appendChild(right)

  dock.appendChild(inner)
}

function renderOptionsForm(state: LaunchComposerState, controller: TaskLaunchController): HTMLElement {
  const section = el("section", "composer-section")
  section.appendChild(el("h3", "lc-group-label", "IDE, Model & Session Options"))

  const ides = state.options?.ides ?? []
  const topIde = state.options?.quotapus.topSuggestion?.ide
  const ideGrid = el("div", "composer-ide-grid")
  ideGrid.setAttribute("role", "radiogroup")
  ideGrid.setAttribute("aria-label", "Target agentic IDE")

  for (const ideEntry of ides) {
    const active = state.ide === ideEntry.id
    const qInfo = quotaForIde(state, ideEntry.id)
    const btn = el(
      "button",
      `lc-card is-compact composer-ide-card${ideEntry.available ? "" : " is-dimmed"}`,
    )
    if (active) btn.dataset.tone = "accent"
    btn.type = "button"
    btn.dataset.ideChoice = ideEntry.id
    btn.disabled = !ideEntry.available
    btn.setAttribute("role", "radio")
    btn.setAttribute("aria-checked", String(active))

    const row = el("div", "drawer-section-head")
    row.appendChild(el("strong", "", ideEntry.label))
    if (ideEntry.id === topIde) row.appendChild(makeMetaChip("Top pick", "good"))
    else if (!ideEntry.available) row.appendChild(makeMetaChip("Missing", "bad"))
    btn.appendChild(row)

    const meta = el("div", "chip-row")
    if (qInfo.rec) {
      meta.appendChild(makeMetaChip(`${formatPercent(qInfo.rec.usableShareLeft)} left`, toneForPace(qInfo.rec.paceStatus)))
    } else if (qInfo.excl) {
      const tone = qInfo.excl.kind === "exhausted" || qInfo.excl.kind === "rate_limited" ? "bad" : "other"
      meta.appendChild(makeMetaChip(qInfo.excl.kind.replace("_", " "), tone))
    }
    if (ideEntry.models.length > 0) {
      meta.appendChild(
        el("span", "lc-small-print", `${ideEntry.models.length} model${ideEntry.models.length === 1 ? "" : "s"}`),
      )
    }
    btn.appendChild(meta)
    btn.addEventListener("click", () => controller.setIde(ideEntry.id))
    ideGrid.appendChild(btn)
  }
  section.appendChild(ideGrid)

  const info = activeIdeInfo(state)
  const fields = el("div", "composer-fields")

  const modelField = el("div", "lc-field")
  const modelLbl = el("label", "lc-field-label", "Model")
  modelLbl.setAttribute("for", "composer-model-select")
  modelField.appendChild(modelLbl)
  const modelSelect = el("select", "lc-input")
  modelSelect.id = "composer-model-select"
  const defOpt = el("option", "", "IDE default")
  defOpt.value = ""
  modelSelect.appendChild(defOpt)
  for (const m of info?.models ?? []) {
    const suffix = m.source === "quotapus" ? " · quotapus" : m.source === "config" ? " · config" : ""
    const opt = el("option", "", `${m.label}${suffix}`)
    opt.value = m.id
    modelSelect.appendChild(opt)
  }
  const customOpt = el("option", "", "Custom model tag…")
  customOpt.value = CUSTOM_MODEL_SENTINEL
  modelSelect.appendChild(customOpt)
  modelSelect.value = state.useCustomModel ? CUSTOM_MODEL_SENTINEL : state.model
  modelSelect.addEventListener("change", () => {
    if (modelSelect.value === CUSTOM_MODEL_SENTINEL) controller.setModel("", true)
    else controller.setModel(modelSelect.value, false)
  })
  modelField.appendChild(modelSelect)
  if (state.useCustomModel) {
    const customInput = el("input", "lc-input composer-custom-model")
    customInput.id = "composer-custom-model-input"
    customInput.type = "text"
    customInput.placeholder = "provider/model or alias"
    customInput.value = state.customModel
    customInput.addEventListener("input", () => controller.setCustomModel(customInput.value))
    modelField.appendChild(customInput)
  }
  fields.appendChild(modelField)

  const effortField = el("div", "lc-field")
  const effortLbl = el("label", "lc-field-label", "Reasoning effort")
  effortLbl.setAttribute("for", "composer-effort-select")
  effortField.appendChild(effortLbl)
  const effortSelect = el("select", "lc-input")
  effortSelect.id = "composer-effort-select"
  const allowedEfforts = info?.capabilities.efforts ?? []
  const effDef = el("option", "", allowedEfforts.length === 0 ? "Not supported by IDE" : "IDE default")
  effDef.value = ""
  effortSelect.appendChild(effDef)
  for (const lvl of allowedEfforts) {
    const opt = el("option", "", EFFORT_LABELS[lvl])
    opt.value = lvl
    effortSelect.appendChild(opt)
  }
  effortSelect.disabled = allowedEfforts.length === 0
  effortSelect.value = state.effort
  effortSelect.addEventListener("change", () => controller.setEffort(effortSelect.value as "" | LaunchEffort))
  effortField.appendChild(effortSelect)
  fields.appendChild(effortField)

  const modeField = el("div", "lc-field")
  const modeLbl = el("label", "lc-field-label", "Execution mode")
  modeLbl.setAttribute("for", "composer-mode-select")
  modeField.appendChild(modeLbl)
  const modeSelect = el("select", "lc-input")
  modeSelect.id = "composer-mode-select"
  const allowedModes = info?.capabilities.modes ?? ["default"]
  for (const m of allowedModes) {
    const opt = el("option", "", MODE_LABELS[m])
    opt.value = m
    modeSelect.appendChild(opt)
  }
  const chosenModelNow = (state.useCustomModel ? state.customModel : state.model).trim()
  const opencodeMiniLocked = state.ide === "opencode" && Boolean(chosenModelNow)
  modeSelect.disabled = allowedModes.length <= 1 || opencodeMiniLocked
  modeSelect.value = opencodeMiniLocked ? "default" : state.mode
  modeSelect.addEventListener("change", () => controller.setMode(modeSelect.value as LaunchMode))
  modeField.appendChild(modeSelect)
  fields.appendChild(modeField)
  section.appendChild(fields)

  const extraField = el("div", "lc-field")
  const extraLabel = el("label", "lc-field-label", "Extra instructions (optional)")
  extraLabel.setAttribute("for", "composer-extra-input")
  extraField.appendChild(extraLabel)
  const extraArea = el("textarea", "lc-input composer-extra-textarea")
  extraArea.id = "composer-extra-input"
  extraArea.rows = 2
  extraArea.placeholder = "Optional guidance appended to the combined task prompt (e.g. execution order, constraints)…"
  extraArea.value = state.extraInstructions
  extraArea.addEventListener("input", () => controller.setExtraInstructions(extraArea.value))
  extraField.appendChild(extraArea)
  section.appendChild(extraField)

  const promptField = el("div", "lc-field")
  const promptHead = el("div", "drawer-section-head")
  const promptLabel = el("label", "lc-field-label", "Combined launch prompt preview (editable)")
  promptLabel.setAttribute("for", "composer-prompt-input")
  promptHead.appendChild(promptLabel)
  const promptStatus = el("div", "chip-row")
  if (state.promptEdited) {
    promptStatus.appendChild(makeMetaChip("Edited", "accent"))
    const resetBtn = el("button", "lc-text-button", "Reset to generated")
    resetBtn.type = "button"
    resetBtn.addEventListener("click", () => controller.resetPromptText())
    promptStatus.appendChild(resetBtn)
  }
  promptHead.appendChild(promptStatus)
  promptField.appendChild(promptHead)

  const promptArea = el("textarea", "lc-input lc-mono composer-prompt-textarea")
  promptArea.id = "composer-prompt-input"
  promptArea.rows = 5
  promptArea.value = state.promptText
  promptArea.placeholder = "Select one or more tasks to generate the session prompt…"
  promptArea.addEventListener("input", () => controller.setPromptText(promptArea.value))
  promptField.appendChild(promptArea)
  section.appendChild(promptField)

  return section
}

/** Bind and keep the persistent Launch Dock, top-bar trigger, and slide-up Launch Composer sheet synchronized. */
export function mountLaunchComposer(
  elements: LaunchComposerElements,
  controller: TaskLaunchController,
  onOpenQuotapus?: () => void,
): () => void {
  const render = (): void => {
    const state = controller.getState()
    const count = state.selectedTasks.length
    const enabled = state.launcher?.enabled !== false

    elements.topbarBtn.hidden = !enabled
    elements.topbarCount.textContent = String(count)
    elements.topbarCount.hidden = count === 0
    elements.topbarBtn.setAttribute("aria-expanded", String(state.composerOpen))
    document.body.classList.toggle("has-launch-dock", count > 0 && !state.composerOpen && enabled)

    renderDockBar(elements.dockBar, state, controller)

    const open = state.composerOpen && enabled
    elements.backdrop.hidden = !open
    elements.sheet.dataset.open = String(open)
    elements.sheet.setAttribute("aria-hidden", String(!open))
    document.body.classList.toggle("has-launch-composer", open)
    if (!open) return

    const activeEl = document.activeElement
    const activeId = activeEl instanceof HTMLElement && elements.sheet.contains(activeEl) ? activeEl.id : ""
    const selStart =
      activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement ? activeEl.selectionStart : null
    const selEnd =
      activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement ? activeEl.selectionEnd : null

    elements.sheet.replaceChildren()
    const panel = el("div", "lc-drawer-panel composer-panel")

    const head = el("div", "lc-panel-head composer-head")
    const headLeft = el("div", "chip-row")
    headLeft.appendChild(el("h2", "", "Launch Session Composer"))
    const cnt = el("span", "lc-count", count === 1 ? "1 task" : `${count} tasks`)
    cnt.dataset.tone = count > 0 ? "accent" : "open"
    headLeft.appendChild(cnt)
    if (state.launcher?.terminal) headLeft.appendChild(makeMetaChip(state.launcher.terminal, undefined, "Terminal"))
    head.appendChild(headLeft)

    const closeBtn = el("button", "lc-icon-button is-quiet", "×")
    closeBtn.type = "button"
    closeBtn.setAttribute("aria-label", "Close Launch Composer")
    closeBtn.addEventListener("click", () => controller.closeComposer())
    head.appendChild(closeBtn)
    panel.appendChild(head)

    const body = el("div", "composer-body")
    body.appendChild(renderSelectedTasksSection(state, controller))
    body.appendChild(renderQuotapusSection(state, controller, onOpenQuotapus))
    body.appendChild(renderOptionsForm(state, controller))
    panel.appendChild(body)

    const foot = el("div", "lc-dialog-foot composer-footer")
    const info = activeIdeInfo(state)
    const chosenModel = (state.useCustomModel ? state.customModel : state.model).trim()
    const summaryParts = [
      info?.label ?? state.ide,
      chosenModel || "IDE default model",
      count === 1 ? state.selectedTasks[0]!.shortId : `${count} tasks combined`,
    ]
    foot.appendChild(el("span", "lc-small-print composer-footer-summary", summaryParts.join(" · ")))

    const actions = el("div", "chip-row")
    const cancelBtn = el("button", "lc-button lc-button-small", "Close")
    cancelBtn.type = "button"
    cancelBtn.addEventListener("click", () => controller.closeComposer())
    actions.appendChild(cancelBtn)

    const canLaunch =
      !state.launching &&
      count > 0 &&
      Boolean(state.launcher?.terminal) &&
      Boolean(info ? info.available : state.launcher?.ides.some((i) => i.id === state.ide && i.available))
    const launchBtn = el(
      "button",
      "lc-button lc-button-small lc-button-primary",
      state.launching ? "Launching…" : count > 1 ? `Launch Combined (${count})` : "Launch Session",
    )
    launchBtn.id = "composer-launch-btn"
    launchBtn.type = "button"
    launchBtn.disabled = !canLaunch
    if (!state.launcher?.terminal) launchBtn.title = "No supported terminal emulator detected on this host"
    else if (count === 0) launchBtn.title = "Select at least one task to launch"
    launchBtn.addEventListener("click", () => void controller.launchSelected())
    actions.appendChild(launchBtn)
    foot.appendChild(actions)
    panel.appendChild(foot)

    elements.sheet.appendChild(panel)

    if (activeId) {
      const restored = document.getElementById(activeId)
      if (restored instanceof HTMLInputElement || restored instanceof HTMLTextAreaElement) {
        restored.focus()
        if (selStart !== null && selEnd !== null) restored.setSelectionRange(selStart, selEnd)
      }
    }
  }

  elements.topbarBtn.addEventListener("click", () => {
    if (controller.getState().composerOpen) controller.closeComposer()
    else controller.openComposer()
  })
  elements.backdrop.addEventListener("click", () => controller.closeComposer())

  const unsubscribe = controller.subscribe(render)
  render()
  return unsubscribe
}
