import { el } from "./element.js"
import { clearTaskHandoff, submitTaskHandoff } from "./handoff-client.js"
import type { HandoffDrawerOptions } from "./handoff-actions.js"
import type { TaskDetail } from "./types.js"

/**
 * Render the inline human-handover response block directly inside the Structured Handoff
 * drawer card (`SRQ-RAT-213`, `SRQ-RAT-214`): type outcome once and hand back & launch an IDE,
 * hand back to the agent queue (or configured dispatcher when `ui.launch.dispatcher` is enabled),
 * or clear the handoff.
 */
export function buildHumanRespondForm(
  task: TaskDetail,
  options: HandoffDrawerOptions,
  onOpenFullEditor: () => void,
): HTMLElement {
  const dispatcher = options.dispatcher?.enabled ? options.dispatcher : undefined
  const wrap = el("div", "handoff-respond-form")
  wrap.dataset.humanRespond = task.id

  const errBox = el("div", "lc-explain-box")
  errBox.dataset.tone = "bad"
  errBox.setAttribute("role", "alert")
  errBox.hidden = true
  wrap.appendChild(errBox)

  const field = el("div", "lc-field")
  const lbl = el("label", "lc-field-label", "Your response / next step for the agent")
  lbl.setAttribute("for", "drawer-human-response-input")
  field.appendChild(lbl)
  const input = el("input", "lc-input")
  input.id = "drawer-human-response-input"
  input.type = "text"
  input.maxLength = 240
  input.placeholder = "What did you do or decide? (e.g. Verified checks #3-#5 — ready to wrap up)"
  field.appendChild(input)
  wrap.appendChild(field)

  const row = el("div", "chip-row")
  const ideBtn = options.onOpenLaunch
    ? el(
        "button",
        dispatcher ? "lc-button lc-button-small" : "lc-button lc-button-small lc-button-primary",
        "Hand back & Launch IDE…",
      )
    : undefined
  if (ideBtn) {
    ideBtn.type = "button"
    ideBtn.dataset.action = "drawer-handback-launch"
  }

  const queueBtn = el(
    "button",
    dispatcher || !ideBtn ? "lc-button lc-button-small lc-button-primary" : "lc-button lc-button-small",
    dispatcher ? `Send to ${dispatcher.label}` : "Hand back to agent",
  )
  queueBtn.type = "button"
  queueBtn.dataset.action = dispatcher ? "drawer-send-supervisor" : "drawer-handback-agent"

  const clearBtn = el("button", "lc-button lc-button-small", "Clear handoff")
  clearBtn.type = "button"
  clearBtn.dataset.action = "drawer-clear-handoff"

  const editBtn = el("button", "lc-text-button lc-small-print", "Host / schedule…")
  editBtn.type = "button"
  editBtn.addEventListener("click", onOpenFullEditor)

  const allBtns = [queueBtn, ...(ideBtn ? [ideBtn] : []), clearBtn]

  queueBtn.addEventListener("click", () => {
    const summary = input.value.trim()
    if (!summary) {
      const targetName = dispatcher ? dispatcher.label : "the next agent"
      errBox.replaceChildren(el("p", "note-body", `Enter what you did or decided so ${targetName} knows the next step.`))
      errBox.hidden = false
      input.focus()
      return
    }
    errBox.hidden = true
    for (const b of allBtns) b.disabled = true
    void submitTaskHandoff(task.id, { to: "agent", summary, status: "open" }).then((res) => {
      for (const b of allBtns) b.disabled = false
      if (!res.ok) {
        errBox.replaceChildren(el("p", "note-body", res.detail))
        errBox.hidden = false
        return
      }
      const msg = dispatcher
        ? `Handed ${task.shortId} back to ${dispatcher.label}`
        : `Handed ${task.shortId} back to agent queue`
      options.onTaskUpdated?.(res.detail, msg)
    })
  })

  if (ideBtn) {
    ideBtn.addEventListener("click", () => {
      options.onOpenLaunch?.("interactive", input.value.trim() || undefined)
    })
  }

  clearBtn.addEventListener("click", () => {
    errBox.hidden = true
    for (const b of allBtns) b.disabled = true
    void clearTaskHandoff(task.id).then((res) => {
      for (const b of allBtns) b.disabled = false
      if (!res.ok) {
        errBox.replaceChildren(el("p", "note-body", res.detail))
        errBox.hidden = false
        return
      }
      options.onTaskUpdated?.(res.detail, `Cleared human handoff on ${task.shortId}`)
    })
  })

  if (dispatcher) {
    row.appendChild(queueBtn)
    if (ideBtn) row.appendChild(ideBtn)
  } else {
    if (ideBtn) row.appendChild(ideBtn)
    row.appendChild(queueBtn)
  }
  row.appendChild(clearBtn)
  row.appendChild(editBtn)
  wrap.appendChild(row)
  return wrap
}

/**
 * Render an inline Unblock card for manually blocked tasks (without veto or unresolved blockers)
 * using the existing `POST /api/tasks/:id/handoff` (`to: "agent", status: "open"`) route (`SRQ-RAT-214`).
 */
export function renderManualUnblockSection(
  task: TaskDetail,
  options: HandoffDrawerOptions,
): HTMLElement | undefined {
  const isManualBlock =
    task.effectiveStatus === "blocked" &&
    task.holdReasons.includes("manual-block") &&
    !task.veto &&
    !task.handoff &&
    task.unresolvedBlockers.length === 0 &&
    !task.claimActive
  if (!isManualBlock) return undefined

  const section = el("section", "drawer-section")
  section.dataset.manualUnblock = task.id
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", "Unblock Task"))
  section.appendChild(head)

  const card = el("div", "lc-card is-compact lc-attn-primary")
  card.dataset.tone = "warn"

  const errBox = el("div", "lc-explain-box")
  errBox.dataset.tone = "bad"
  errBox.setAttribute("role", "alert")
  errBox.hidden = true
  card.appendChild(errBox)

  const field = el("div", "lc-field")
  const lbl = el("label", "lc-field-label", "Unblock note / next step (moves status to open)")
  lbl.setAttribute("for", "drawer-unblock-summary-input")
  field.appendChild(lbl)
  const input = el("input", "lc-input")
  input.id = "drawer-unblock-summary-input"
  input.type = "text"
  input.maxLength = 240
  input.placeholder = "e.g. Prerequisite resolved — ready for agent execution"
  field.appendChild(input)
  card.appendChild(field)

  const row = el("div", "chip-row")
  const unblockBtn = el("button", "lc-button lc-button-small lc-button-primary", "Unblock to Open")
  unblockBtn.type = "button"
  unblockBtn.dataset.action = "drawer-unblock-open"
  unblockBtn.addEventListener("click", () => {
    const summary = input.value.trim() || "Unblocked in rattorney ui — ready for next step"
    errBox.hidden = true
    unblockBtn.disabled = true
    void submitTaskHandoff(task.id, { to: "agent", summary, status: "open" }).then((res) => {
      unblockBtn.disabled = false
      if (!res.ok) {
        errBox.replaceChildren(el("p", "note-body", res.detail))
        errBox.hidden = false
        return
      }
      options.onTaskUpdated?.(res.detail, `Unblocked ${task.shortId} to open`)
    })
  })
  row.appendChild(unblockBtn)
  card.appendChild(row)
  section.appendChild(card)
  return section
}
