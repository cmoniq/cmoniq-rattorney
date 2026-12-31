import { makeCockpitLink, sessionStudioUrl } from "./cockpit-urls.js"
import { el, formatHandoffAfter, formatTimestamp, makeMetaChip } from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import {
  clearTaskHandoff,
  makeCliCopyRow,
  submitTaskHandoff,
  type HandoffActionPayload,
  type HandoffMutationResult,
} from "./handoff-client.js"
import { buildHumanRespondForm } from "./handoff-respond.js"
import { addDrawerFact as addFact, makeDrawerSection as makeSection } from "./render-drawer-sections.js"
import type { LaunchDispatcherInfo, SiblingCockpits, TaskDetail, TaskDetailResponse, TaskHandoffActor } from "./types.js"

export { clearTaskHandoff, makeCliCopyRow, submitTaskHandoff, type HandoffActionPayload, type HandoffMutationResult }

const UI_ORIGIN_SESSION = "rattorney-ui"

export interface HandoffDrawerOptions {
  readonly cockpits: SiblingCockpits
  readonly localHost?: string
  readonly knownHosts?: readonly string[]
  readonly dispatcher?: LaunchDispatcherInfo
  readonly onOpenSession?: (sessionId: string) => void
  readonly onOpenLaunch?: (target: "interactive" | "supervisor", initialSummary?: string) => void
  readonly onTaskUpdated?: (detail: TaskDetailResponse, message: string) => void
  readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
}

function isoPlusHours(hours: number): string {
  return new Date(Date.now() + hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z")
}

function isoTomorrowUtcDate(): string {
  return new Date(Date.now() + 24 * 3_600_000).toISOString().slice(0, 10)
}

function buildHandoffEditor(
  task: TaskDetail,
  presetActor: TaskHandoffActor,
  options: HandoffDrawerOptions,
  onClose: () => void,
): HTMLElement {
  const wrap = el("div", "handoff-editor")
  wrap.setAttribute("role", "region")
  wrap.setAttribute("aria-label", "Edit structured handoff")

  const errorBox = el("div", "lc-explain-box")
  errorBox.dataset.tone = "bad"
  errorBox.setAttribute("role", "alert")
  errorBox.hidden = true
  wrap.appendChild(errorBox)

  const grid = el("div", "handoff-editor-grid")

  const actorField = el("div", "lc-field")
  const actorLabel = el("label", "lc-field-label", "Actor")
  actorLabel.setAttribute("for", "handoff-actor-select")
  actorField.appendChild(actorLabel)
  const actorSelect = el("select", "lc-input")
  actorSelect.id = "handoff-actor-select"
  for (const actor of ["agent", "human"] as const) {
    const opt = el("option", "", actor === "agent" ? "agent" : "human")
    opt.value = actor
    actorSelect.appendChild(opt)
  }
  actorSelect.value = presetActor
  actorField.appendChild(actorSelect)
  grid.appendChild(actorField)

  const hostField = el("div", "lc-field")
  const hostLabel = el("label", "lc-field-label", "Target host")
  hostLabel.setAttribute("for", "handoff-host-input")
  hostField.appendChild(hostLabel)
  const hostInput = el("input", "lc-input")
  hostInput.id = "handoff-host-input"
  hostInput.type = "text"
  hostInput.placeholder = options.localHost || "e.g. workstation-a"
  hostInput.value =
    presetActor === "agent" && task.handoff?.to === "human"
      ? (options.localHost ?? task.handoff.host ?? "")
      : (task.handoff?.host ?? "")
  hostField.appendChild(hostInput)
  const hostSuggestions = [...new Set([options.localHost, ...(options.knownHosts ?? [])].filter(Boolean) as string[])]
  if (hostSuggestions.length > 0) {
    const chips = el("div", "chip-row")
    for (const hostName of hostSuggestions.slice(0, 4)) {
      const btn = el("button", "lc-text-button", hostName)
      btn.type = "button"
      btn.addEventListener("click", () => {
        hostInput.value = hostName
      })
      chips.appendChild(btn)
    }
    hostField.appendChild(chips)
  }
  grid.appendChild(hostField)

  const afterField = el("div", "lc-field")
  const afterLabel = el("label", "lc-field-label", "After (UTC)")
  afterLabel.setAttribute("for", "handoff-after-input")
  afterField.appendChild(afterLabel)
  const afterInput = el("input", "lc-input lc-mono")
  afterInput.id = "handoff-after-input"
  afterInput.type = "text"
  afterInput.placeholder = "YYYY-MM-DD or 2026-12-30T16:00:00Z"
  afterInput.value =
    presetActor === "agent" && task.handoff?.to === "human" ? "" : (task.handoff?.after ?? "")
  afterField.appendChild(afterInput)
  const quickTimes = el("div", "chip-row")
  for (const [lbl, calc] of [
    ["+1h", () => isoPlusHours(1)],
    ["+24h", () => isoPlusHours(24)],
    ["Tomorrow", () => isoTomorrowUtcDate()],
    ["Clear", () => ""],
  ] as const) {
    const btn = el("button", "lc-text-button", lbl)
    btn.type = "button"
    btn.addEventListener("click", () => {
      afterInput.value = calc()
    })
    quickTimes.appendChild(btn)
  }
  afterField.appendChild(quickTimes)
  grid.appendChild(afterField)
  wrap.appendChild(grid)

  const summaryField = el("div", "lc-field")
  const summaryLabel = el("label", "lc-field-label", "Next-step summary (required, max 240 chars)")
  summaryLabel.setAttribute("for", "handoff-summary-input")
  summaryField.appendChild(summaryLabel)
  const summaryInput = el("input", "lc-input")
  summaryInput.id = "handoff-summary-input"
  summaryInput.type = "text"
  summaryInput.maxLength = 240
  summaryInput.placeholder = "Concrete next action for the receiving actor…"
  summaryInput.value =
    presetActor === "agent" && task.handoff?.to === "human" ? "" : (task.handoff?.summary ?? "")
  summaryField.appendChild(summaryInput)
  wrap.appendChild(summaryField)

  const noteField = el("div", "lc-field")
  const noteLabel = el("label", "lc-field-label", "Detailed handoff note (optional)")
  noteLabel.setAttribute("for", "handoff-note-input")
  noteField.appendChild(noteLabel)
  const noteArea = el("textarea", "lc-input")
  noteArea.id = "handoff-note-input"
  noteArea.rows = 2
  noteArea.placeholder = "Optional extra context appended as a handoff note (defaults to summary)…"
  noteField.appendChild(noteArea)
  wrap.appendChild(noteField)

  const actions = el("div", "chip-row")
  const saveBtn = el("button", "lc-button lc-button-small lc-button-primary", "Save handoff")
  saveBtn.type = "button"
  const cancelBtn = el("button", "lc-button lc-button-small", "Cancel")
  cancelBtn.type = "button"
  cancelBtn.addEventListener("click", onClose)

  saveBtn.addEventListener("click", () => {
    const summary = summaryInput.value.trim()
    if (!summary) {
      errorBox.replaceChildren(el("p", "note-body", "Summary is required (1–240 characters)."))
      errorBox.hidden = false
      summaryInput.focus()
      return
    }
    const payload: HandoffActionPayload = {
      to: actorSelect.value as TaskHandoffActor,
      summary,
      ...(hostInput.value.trim() ? { host: hostInput.value.trim() } : {}),
      ...(afterInput.value.trim() ? { after: afterInput.value.trim() } : {}),
      ...(noteArea.value.trim() ? { note: noteArea.value.trim() } : {}),
    }
    saveBtn.disabled = true
    errorBox.hidden = true
    void submitTaskHandoff(task.id, payload).then((res) => {
      saveBtn.disabled = false
      if (!res.ok) {
        errorBox.replaceChildren(el("p", "note-body", res.detail))
        errorBox.hidden = false
        return
      }
      options.onTaskUpdated?.(res.detail, `Saved ${payload.to} handoff on ${task.shortId}`)
    })
  })

  actions.appendChild(saveBtn)
  actions.appendChild(cancelBtn)
  wrap.appendChild(actions)
  return wrap
}

/**
 * Render the Structured Handoff drawer section (`SRQ-RAT-213`, `SRQ-RAT-214`):
 * readable countdown/local+UTC time, clickable `From session`, narrow CSRF-guarded handoff actions,
 * and copyable CLI commands.
 */
export function renderHandoffDrawerSection(
  task: TaskDetail,
  options: HandoffDrawerOptions,
): HTMLElement | undefined {
  const terminal = isTerminalTaskStatus(task.status)
  if (!task.handoff && terminal) return undefined

  const { section, head } = makeSection("Structured Handoff")
  if (task.handoff) {
    head.appendChild(
      makeMetaChip(
        task.handoff.to === "human" ? "Needs human" : "Agent handoff",
        task.handoff.to === "human" ? "bad" : "warn",
      ),
    )
  }

  const card = el(
    "div",
    `lc-card is-compact${task.handoff?.to === "human" ? " lc-attn-primary" : ""}`,
  )
  if (task.handoff) {
    card.dataset.tone = task.handoff.to === "human" ? "bad" : "warn"
    const dl = el("dl", "lc-fact-list")
    addFact(dl, "Next actor", task.handoff.to, true)
    addFact(dl, "Summary", task.handoff.summary)
    if (task.handoff.host) {
      const hostRow = el("div", "chip-row")
      hostRow.appendChild(el("span", "lc-mono", task.handoff.host))
      if (options.localHost && task.handoff.host === options.localHost) {
        hostRow.appendChild(makeMetaChip("This host", "good"))
      } else if (options.localHost) {
        hostRow.appendChild(makeMetaChip(`UI on ${options.localHost}`, "warn"))
      }
      addFact(dl, "Target host", hostRow)
    }
    if (task.handoff.after) {
      const formatted = formatHandoffAfter(task.handoff.after)
      addFact(dl, "Earliest resume", formatted ? formatted.full : task.handoff.after, !formatted)
    }
    addFact(dl, "Recorded", formatTimestamp(task.handoff.at), true)
    if (task.handoff.fromSession) {
      const src = task.handoff.fromSession
      if (src === UI_ORIGIN_SESSION) {
        addFact(dl, "Origin", "Recorded in rattorney ui")
      } else {
        const fromRow = el("div", "chip-row")
        if (options.onOpenSession) {
          const loadBtn = el("button", "lc-button lc-button-small lc-mono", src.length > 22 ? `${src.slice(0, 18)}…` : src)
          loadBtn.type = "button"
          loadBtn.title = `Open session timeline for ${src}`
          loadBtn.addEventListener("click", () => options.onOpenSession?.(src))
          fromRow.appendChild(loadBtn)
        } else {
          fromRow.appendChild(el("span", "lc-mono", src))
        }
        const studioHref = sessionStudioUrl(options.cockpits, src)
        if (studioHref) {
          fromRow.appendChild(makeCockpitLink(studioHref, "Studio", `Inspect session ${src} in Rizzstructions Studio`))
        }
        addFact(dl, "From session", fromRow)
      }
    }
    card.appendChild(dl)
  } else {
    card.appendChild(
      el(
        "p",
        "lc-small-print",
        "No active structured handoff. Record one to route this task to a human, another host, or a later UTC time.",
      ),
    )
  }

  if (!terminal) {
    const actionArea = el("div", "handoff-action-area")
    const actionError = el("div", "lc-explain-box")
    actionError.dataset.tone = "bad"
    actionError.setAttribute("role", "alert")
    actionError.hidden = true

    const editorHost = el("div", "handoff-editor-host")
    let actionBtnRow: HTMLElement | undefined
    const openEditor = (presetActor: TaskHandoffActor): void => {
      actionError.hidden = true
      if (actionBtnRow) actionBtnRow.hidden = true
      editorHost.replaceChildren(
        buildHandoffEditor(task, presetActor, options, () => {
          editorHost.replaceChildren()
          if (actionBtnRow) actionBtnRow.hidden = false
        }),
      )
    }

    if (task.claimActive && task.claim) {
      actionArea.appendChild(
        el(
          "p",
          "lc-small-print",
          `Actively claimed by session ${task.claim.sessionId} until ${formatTimestamp(task.claim.leaseExpiresAt)} — UI handoff actions stay fenced while the lease is live.`,
        ),
      )
    } else if (task.handoff?.to === "human") {
      const respondForm = buildHumanRespondForm(task, options, () => openEditor("agent"))
      actionBtnRow = respondForm
      actionArea.appendChild(respondForm)
    } else {
      const btnRow = el("div", "chip-row")
      actionBtnRow = btnRow
      const editBtn = el(
        "button",
        "lc-button lc-button-small",
        task.handoff ? "Edit handoff…" : "Record handoff…",
      )
      editBtn.type = "button"
      editBtn.addEventListener("click", () => openEditor(task.handoff?.to ?? "agent"))
      btnRow.appendChild(editBtn)

      if (task.handoff) {
        const clearBtn = el("button", "lc-button lc-button-small", "Clear handoff")
        clearBtn.type = "button"
        clearBtn.addEventListener("click", () => {
          clearBtn.disabled = true
          actionError.hidden = true
          void clearTaskHandoff(task.id).then((res) => {
            clearBtn.disabled = false
            if (!res.ok) {
              actionError.replaceChildren(el("p", "note-body", res.detail))
              actionError.hidden = false
              return
            }
            options.onTaskUpdated?.(res.detail, `Cleared structured handoff on ${task.shortId}`)
          })
        })
        btnRow.appendChild(clearBtn)
      }
      actionArea.appendChild(btnRow)
    }

    actionArea.appendChild(actionError)
    actionArea.appendChild(editorHost)

    const cliFold = el("details", "lc-disclosure")
    cliFold.appendChild(el("summary", "", "CLI commands"))
    const cliBody = el("div", "lc-disclosure-body cli-copy-list")
    cliBody.appendChild(
      makeCliCopyRow(
        "Hand off to agent",
        `rattorney task handoff ${task.shortId} --to agent --summary "<next step>"`,
        options.onToast,
      ),
    )
    if (task.handoff) {
      cliBody.appendChild(
        makeCliCopyRow("Clear handoff", `rattorney task update ${task.shortId} --clear-handoff`, options.onToast),
      )
      if (task.holdReasons.includes("human-handoff") || task.holdReasons.includes("handoff-wait")) {
        cliBody.appendChild(
          makeCliCopyRow(
            "Claim overriding handoff",
            `rattorney task claim ${task.shortId} --ignore-handoff`,
            options.onToast,
          ),
        )
      }
    }
    cliFold.appendChild(cliBody)
    actionArea.appendChild(cliFold)
    card.appendChild(actionArea)
  }

  section.appendChild(card)
  return section
}
