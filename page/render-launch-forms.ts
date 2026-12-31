import { el, makeMetaChip } from "./element.js"
import type { LaunchComposerState, TaskLaunchController } from "./ide-launch.js"
import {
  getActiveDispatcher,
  type HumanHandoverResolution,
  type LaunchEffort,
  type LaunchMode,
  type LaunchTarget,
} from "./launch-types.js"
import { activeIdeInfo, formatIdeQuotaWindowLabel, makeIdeFitChip, quotaForIde, toneForPace } from "./render-launch-sections.js"

const CUSTOM_MODEL_SENTINEL = "__custom__"

const MODE_LABELS: Readonly<Record<LaunchMode, string>> = {
  default: "IDE default", "accept-edits": "Accept edits", auto: "Auto-approve", plan: "Plan / Read-only",
}
const EFFORT_LABELS: Readonly<Record<LaunchEffort, string>> = {
  low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
}

function makeField(id: string, label: string): HTMLDivElement {
  const field = el("div", "lc-field")
  const lbl = el("label", "lc-field-label", label)
  lbl.setAttribute("for", id)
  field.appendChild(lbl)
  return field
}

function isoPlusHours(hours: number): string {
  return new Date(Date.now() + hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z")
}

function isoTomorrowUtcDate(): string {
  return new Date(Date.now() + 24 * 3_600_000).toISOString().slice(0, 10)
}

export function renderTargetSwitcher(state: LaunchComposerState, controller: TaskLaunchController): HTMLElement | undefined {
  const dispatcher = getActiveDispatcher(state.launcher)
  if (!dispatcher) return undefined

  const section = el("section", "composer-section composer-target-section")
  const row = el("div", "composer-target-row")

  const seg = el("div", "lc-segmented")
  seg.setAttribute("role", "radiogroup")
  seg.setAttribute("aria-label", "Launch target")

  const targets: readonly (readonly [LaunchTarget, string])[] = [
    ["interactive", "Interactive session"],
    ["supervisor", `${dispatcher.label} (autonomous)`],
  ]
  for (const [value, label] of targets) {
    const active = state.target === value
    const btn = el("button", "lc-seg-btn", label)
    btn.type = "button"
    btn.dataset.launchTarget = value
    btn.setAttribute("role", "radio")
    btn.setAttribute("aria-checked", String(active))
    btn.setAttribute("aria-pressed", String(active))
    btn.addEventListener("click", () => controller.setTarget(value))
    seg.appendChild(btn)
  }
  row.appendChild(seg)

  const hintText =
    state.target === "supervisor"
      ? `Hands off to the agent queue (status -> open) so ${dispatcher.label} picks it up unattended.`
      : state.launcher?.terminal
        ? `Opens a local terminal IDE (${state.launcher.terminal}) on this host.`
        : `No local terminal emulator detected; switch to ${dispatcher.label} to queue autonomously.`
  row.appendChild(el("span", "lc-small-print", hintText))
  section.appendChild(row)
  return section
}

export function renderInteractiveHandoverResolution(
  state: LaunchComposerState,
  controller: TaskLaunchController,
): HTMLElement | undefined {
  const humanCount = state.selectedTasks.filter((t) => t.handoff?.to === "human").length
  if (humanCount === 0) return undefined

  const card = el("section", "lc-card is-compact composer-handover-card lc-attn-primary")
  card.dataset.tone = "warn"
  card.dataset.handoverResolution = state.handoverResolution

  const head = el("div", "drawer-section-head")
  head.appendChild(el("strong", "", `Human handover resolution (${humanCount})`))
  const choices = el("div", "chip-row")
  const modes: readonly (readonly [HumanHandoverResolution, string])[] = [
    ["hand-back", "Hand back & launch"],
    ["ignore-handoff", "Keep handoff & pair (--ignore-handoff)"],
  ]
  for (const [modeVal, label] of modes) {
    const btn = el("button", "lc-choice-pill", label)
    btn.type = "button"
    btn.dataset.handoverMode = modeVal
    btn.setAttribute("aria-pressed", String(state.handoverResolution === modeVal))
    btn.addEventListener("click", () => controller.setHandoverResolution(modeVal))
    choices.appendChild(btn)
  }
  head.appendChild(choices)
  card.appendChild(head)

  if (state.handoverResolution === "hand-back") {
    const field = el("div", "lc-field")
    const lbl = el("label", "lc-field-label", "Outcome / next step for agent (optional — blank clears human handoff)")
    lbl.setAttribute("for", "composer-handover-summary")
    field.appendChild(lbl)
    const input = el("input", "lc-input")
    input.id = "composer-handover-summary"
    input.type = "text"
    input.maxLength = 240
    input.placeholder = "e.g. Rebooted host and verified check #3 — finish remaining checks"
    input.value = state.handoverSummary
    input.addEventListener("input", () => controller.setHandoverSummary(input.value))
    field.appendChild(input)
    card.appendChild(field)
  } else {
    card.appendChild(
      el(
        "p",
        "lc-small-print composer-empty-note",
        "Leaves the human handoff on record and seeds --ignore-handoff claim instructions into the launch prompt.",
      ),
    )
  }
  return card
}

export function renderSupervisorForm(state: LaunchComposerState, controller: TaskLaunchController): HTMLElement {
  const dispatcher = getActiveDispatcher(state.launcher)
  const label = dispatcher?.label ?? "Autonomous runner"
  const section = el("section", "composer-section")
  section.dataset.composerMode = "supervisor"
  const hasHuman = state.selectedTasks.some((t) => t.handoff?.to === "human")

  const summaryField = el("div", "lc-field")
  const summaryLbl = el(
    "label",
    "lc-field-label",
    hasHuman
      ? `Human outcome & next step for ${label} (required, max 240 chars)`
      : `Instructions / handoff summary for ${label} (optional, max 240 chars)`,
  )
  summaryLbl.setAttribute("for", "composer-supervisor-summary")
  summaryField.appendChild(summaryLbl)
  const summaryInput = el("input", "lc-input")
  summaryInput.id = "composer-supervisor-summary"
  summaryInput.type = "text"
  summaryInput.maxLength = 240
  summaryInput.placeholder = hasHuman
    ? `What did you do or decide? Give ${label} the concrete next step…`
    : dispatcher?.defaultSummary ?? `Ready for ${label} execution`
  summaryInput.value = state.handoverSummary
  summaryInput.addEventListener("input", () => controller.setHandoverSummary(summaryInput.value))
  summaryField.appendChild(summaryInput)
  section.appendChild(summaryField)

  const grid = el("div", "composer-supervisor-grid")

  const hostField = el("div", "lc-field")
  const hostLbl = el("label", "lc-field-label", `Target host (blank = any host / ${label})`)
  hostLbl.setAttribute("for", "composer-supervisor-host")
  hostField.appendChild(hostLbl)
  const hostInput = el("input", "lc-input")
  hostInput.id = "composer-supervisor-host"
  hostInput.type = "text"
  hostInput.placeholder = `Any host (recommended for ${label})`
  hostInput.value = state.supervisorHost
  hostInput.addEventListener("input", () => controller.setSupervisorHost(hostInput.value))
  hostField.appendChild(hostInput)

  const hostQuick = el("div", "chip-row")
  const anyBtn = el("button", "lc-text-button", "Any host")
  anyBtn.type = "button"
  anyBtn.addEventListener("click", () => controller.setSupervisorHost(""))
  hostQuick.appendChild(anyBtn)
  const suggestions = [...new Set([state.localHost, ...state.knownHosts].filter(Boolean) as string[])]
  for (const hostName of suggestions.slice(0, 3)) {
    const btn = el("button", "lc-text-button", hostName)
    btn.type = "button"
    btn.addEventListener("click", () => controller.setSupervisorHost(hostName))
    hostQuick.appendChild(btn)
  }
  hostField.appendChild(hostQuick)
  grid.appendChild(hostField)

  const afterField = el("div", "lc-field")
  const afterLbl = el("label", "lc-field-label", "Earliest start (UTC, optional)")
  afterLbl.setAttribute("for", "composer-supervisor-after")
  afterField.appendChild(afterLbl)
  const afterInput = el("input", "lc-input lc-mono")
  afterInput.id = "composer-supervisor-after"
  afterInput.type = "text"
  afterInput.placeholder = "Now (or YYYY-MM-DD / UTC)"
  afterInput.value = state.supervisorAfter
  afterInput.addEventListener("input", () => controller.setSupervisorAfter(afterInput.value))
  afterField.appendChild(afterInput)

  const quickTimes = el("div", "chip-row")
  for (const [lbl, calc] of [
    ["Now", () => ""],
    ["+1h", () => isoPlusHours(1)],
    ["+24h", () => isoPlusHours(24)],
    ["Tomorrow", () => isoTomorrowUtcDate()],
  ] as const) {
    const btn = el("button", "lc-text-button", lbl)
    btn.type = "button"
    btn.addEventListener("click", () => controller.setSupervisorAfter(calc()))
    quickTimes.appendChild(btn)
  }
  afterField.appendChild(quickTimes)
  grid.appendChild(afterField)
  section.appendChild(grid)

  const noteField = el("div", "lc-field")
  const noteLbl = el("label", "lc-field-label", "Additional handoff note (optional)")
  noteLbl.setAttribute("for", "composer-supervisor-note")
  noteField.appendChild(noteLbl)
  const noteInput = el("textarea", "lc-input composer-extra-textarea")
  noteInput.id = "composer-supervisor-note"
  noteInput.rows = 2
  noteInput.placeholder = "Optional detailed context appended as a task handoff note…"
  noteInput.value = state.supervisorNote
  noteInput.addEventListener("input", () => controller.setSupervisorNote(noteInput.value))
  noteField.appendChild(noteInput)
  section.appendChild(noteField)

  const infoCard = el("div", "lc-card is-compact")
  infoCard.appendChild(
    el(
      "p",
      "lc-small-print composer-empty-note",
      "Updates each selected task via POST /api/tasks/:id/handoff (to: agent, status: open) without spawning a local terminal. Actively claimed leases stay fenced (409).",
    ),
  )
  section.appendChild(infoCard)
  return section
}

export function renderOptionsForm(state: LaunchComposerState, controller: TaskLaunchController): HTMLElement {
  const section = el("section", "composer-section")
  section.dataset.composerMode = "interactive"
  section.appendChild(el("h3", "lc-group-label", "IDE, Model & Session Options"))

  const ides = state.options?.ides ?? []
  const topIde = state.options?.quotapus.topSuggestion?.ide
  const ideGrid = el("div", "composer-ide-grid")
  ideGrid.setAttribute("role", "radiogroup")
  ideGrid.setAttribute("aria-label", "Target agentic IDE")

  for (const ideEntry of ides) {
    const active = state.ide === ideEntry.id
    const qInfo = quotaForIde(state, ideEntry.id)
    const btn = el("button", `lc-card is-compact composer-ide-card${ideEntry.available ? "" : " is-dimmed"}`)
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
      meta.appendChild(makeMetaChip(formatIdeQuotaWindowLabel(qInfo.rec), toneForPace(qInfo.rec.paceStatus)))
    } else if (qInfo.excl) {
      const tone = qInfo.excl.kind === "exhausted" || qInfo.excl.kind === "rate_limited" ? "bad" : "other"
      meta.appendChild(makeMetaChip(qInfo.excl.kind.replace("_", " "), tone))
    }
    const fitChip = makeIdeFitChip(state, ideEntry.id)
    if (fitChip) meta.appendChild(fitChip)
    if (ideEntry.models.length > 0) {
      meta.appendChild(el("span", "lc-small-print", `${ideEntry.models.length} model${ideEntry.models.length === 1 ? "" : "s"}`))
    }
    btn.appendChild(meta)
    btn.addEventListener("click", () => controller.setIde(ideEntry.id))
    ideGrid.appendChild(btn)
  }
  section.appendChild(ideGrid)

  const info = activeIdeInfo(state)
  const fields = el("div", "composer-fields")

  const modelField = makeField("composer-model-select", "Model")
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

  const effortField = makeField("composer-effort-select", "Reasoning effort")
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

  const modeField = makeField("composer-mode-select", "Execution mode")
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

  const extraField = makeField("composer-extra-input", "Extra instructions (optional)")
  const extraInput = el("input", "lc-input")
  extraInput.id = "composer-extra-input"
  extraInput.type = "text"
  extraInput.placeholder = "Optional guidance appended to the launch prompt (e.g. execution order, constraints)…"
  extraInput.value = state.extraInstructions
  extraInput.addEventListener("input", () => controller.setExtraInstructions(extraInput.value))
  extraField.appendChild(extraInput)
  section.appendChild(extraField)

  const promptFold = el("details", "lc-disclosure")
  promptFold.open = state.promptEdited
  promptFold.appendChild(el("summary", "", state.promptEdited ? "Prompt preview (edited)" : "Prompt preview (auto-generated)"))
  const promptBody = el("div", "lc-disclosure-body")
  if (state.promptEdited) {
    const resetRow = el("div", "chip-row")
    resetRow.appendChild(makeMetaChip("Edited", "accent"))
    const resetBtn = el("button", "lc-text-button", "Reset to generated")
    resetBtn.type = "button"
    resetBtn.addEventListener("click", () => controller.resetPromptText())
    resetRow.appendChild(resetBtn)
    promptBody.appendChild(resetRow)
  }
  const promptArea = el("textarea", "lc-input lc-mono composer-prompt-textarea")
  promptArea.id = "composer-prompt-input"
  promptArea.rows = 4
  promptArea.value = state.promptText
  promptArea.placeholder = "Select one or more tasks to generate the session prompt…"
  promptArea.addEventListener("input", () => controller.setPromptText(promptArea.value))
  promptBody.appendChild(promptArea)
  promptFold.appendChild(promptBody)
  section.appendChild(promptFold)

  return section
}
