import { el, makeMetaChip } from "./element.js"
import type { LaunchComposerState, TaskLaunchController } from "./ide-launch.js"
import { getActiveDispatcher } from "./launch-types.js"
import {
  renderInteractiveHandoverResolution,
  renderOptionsForm,
  renderSupervisorForm,
  renderTargetSwitcher,
} from "./render-launch-forms.js"
import { activeIdeInfo, renderQuotapusSection, renderSelectedTasksSection } from "./render-launch-sections.js"

export interface LaunchComposerElements {
  readonly topbarBtn: HTMLButtonElement
  readonly topbarCount: HTMLElement
  readonly dockBar: HTMLElement
  readonly backdrop: HTMLElement
  readonly sheet: HTMLElement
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
    chip.appendChild(el("strong", "lc-mono launch-task-id", `${task.shortId} `))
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
    count === 1 ? "Launch (1)…" : `Launch Combined (${count})…`,
  )
  openBtn.type = "button"
  openBtn.addEventListener("click", () => controller.openComposer())
  right.appendChild(openBtn)
  inner.appendChild(right)

  dock.appendChild(inner)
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

    const dispatcher = getActiveDispatcher(state.launcher)
    const effectiveTarget = dispatcher ? state.target : "interactive"

    const head = el("div", "lc-panel-head composer-head")
    const headLeft = el("div", "chip-row")
    headLeft.appendChild(el("h2", "", "Launch Session"))
    const cnt = el("span", "lc-count", count === 1 ? "1 task" : `${count} tasks`)
    cnt.dataset.tone = count > 0 ? "accent" : "open"
    headLeft.appendChild(cnt)
    if (effectiveTarget === "interactive" && state.launcher?.terminal) {
      headLeft.appendChild(makeMetaChip(state.launcher.terminal, undefined, "Terminal"))
    }
    head.appendChild(headLeft)

    const closeBtn = el("button", "lc-icon-button is-quiet", "×")
    closeBtn.type = "button"
    closeBtn.setAttribute("aria-label", "Close Launch Composer")
    closeBtn.addEventListener("click", () => controller.closeComposer())
    head.appendChild(closeBtn)
    panel.appendChild(head)

    const body = el("div", "composer-body")
    if (state.dispatchError) {
      const errBox = el("div", "lc-explain-box")
      errBox.dataset.tone = "bad"
      errBox.setAttribute("role", "alert")
      errBox.appendChild(el("p", "note-body", state.dispatchError))
      body.appendChild(errBox)
    }

    body.appendChild(renderSelectedTasksSection(state, controller))
    const switcher = renderTargetSwitcher(state, controller)
    if (switcher) body.appendChild(switcher)

    if (effectiveTarget === "supervisor" && dispatcher) {
      body.appendChild(renderSupervisorForm(state, controller))
    } else {
      const handoverCard = renderInteractiveHandoverResolution(state, controller)
      if (handoverCard) body.appendChild(handoverCard)
      body.appendChild(renderQuotapusSection(state, controller, onOpenQuotapus))
      body.appendChild(renderOptionsForm(state, controller))
    }
    panel.appendChild(body)

    const foot = el("div", "lc-dialog-foot composer-footer")
    const taskLabel = count === 0 ? "No task selected" : count === 1 ? state.selectedTasks[0]!.shortId : `${count} tasks`
    if (effectiveTarget === "supervisor" && dispatcher) {
      const hostLabel = state.supervisorHost.trim() || "any host"
      foot.appendChild(el("span", "lc-small-print composer-footer-summary", `${dispatcher.label} · ${hostLabel} · ${taskLabel}`))
    } else {
      const info = activeIdeInfo(state)
      const chosenModel = (state.useCustomModel ? state.customModel : state.model).trim()
      foot.appendChild(
        el(
          "span",
          "lc-small-print composer-footer-summary",
          [info?.label ?? state.ide, chosenModel || "IDE default model", taskLabel].join(" · "),
        ),
      )
    }

    const actions = el("div", "chip-row")
    const cancelBtn = el("button", "lc-button lc-button-small", "Close")
    cancelBtn.type = "button"
    cancelBtn.addEventListener("click", () => controller.closeComposer())
    actions.appendChild(cancelBtn)

    if (effectiveTarget === "supervisor" && dispatcher) {
      const canDispatch = !state.launching && count > 0
      const sendBtn = el(
        "button",
        "lc-button lc-button-small lc-button-primary",
        state.launching ? "Sending…" : count > 1 ? `Send ${count} to ${dispatcher.label}` : `Send to ${dispatcher.label}`,
      )
      sendBtn.id = "composer-launch-btn"
      sendBtn.type = "button"
      sendBtn.disabled = !canDispatch
      sendBtn.addEventListener("click", () => void controller.dispatchToSupervisor())
      actions.appendChild(sendBtn)
    } else {
      const info = activeIdeInfo(state)
      const canLaunch =
        !state.launching &&
        count > 0 &&
        Boolean(state.launcher?.terminal) &&
        Boolean(info ? info.available : state.launcher?.ides.some((i) => i.id === state.ide && i.available))
      const hasHumanHandBack =
        state.selectedTasks.some((t) => t.handoff?.to === "human") && state.handoverResolution === "hand-back"
      const launchLabel = state.launching
        ? "Launching…"
        : hasHumanHandBack
          ? "Hand back & Launch"
          : count > 1
            ? `Launch Combined (${count})`
            : "Launch Session"
      const launchBtn = el("button", "lc-button lc-button-small lc-button-primary", launchLabel)
      launchBtn.id = "composer-launch-btn"
      launchBtn.type = "button"
      launchBtn.disabled = !canLaunch
      if (!state.launcher?.terminal) launchBtn.title = "No supported terminal emulator detected on this host"
      else if (count === 0) launchBtn.title = "Select at least one task to launch"
      launchBtn.addEventListener("click", () => void controller.launchSelected())
      actions.appendChild(launchBtn)
    }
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
