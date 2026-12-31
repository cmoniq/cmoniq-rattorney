import { updateTaskVerification } from "./action-client.js"
import { el, formatTimestamp, makeMetaChip, telemetryClassForVerification } from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import { makeDrawerSection as makeSection } from "./render-drawer-sections.js"
import type { TaskDetail, TaskDetailResponse, VerificationStatus } from "./types.js"

export interface VerificationSectionOptions {
  readonly onTaskUpdated?: (detail: TaskDetailResponse, message: string) => void
}

/**
 * Render the Verification Checklist drawer section with inline Pass / Fail / Skip / Reset
 * controls (`POST /api/tasks/:id/verification`, `SRQ-RAT-214`) for non-terminal, unfenced tasks.
 */
export function renderInteractiveVerificationSection(
  task: TaskDetail,
  options: VerificationSectionOptions = {},
): HTMLElement {
  const sum = task.verificationSummary
  const { section, head } = makeSection("Verification Checklist", `${sum.passed}/${sum.total}`)
  if (sum.failed > 0) head.appendChild(makeMetaChip(`${sum.failed} failed`, "bad"))
  if (sum.pending > 0) head.appendChild(makeMetaChip(`${sum.pending} pending`, "warn"))
  if (task.verification.length === 0) {
    section.appendChild(el("p", "lc-small-print", "No verification checks recorded."))
    return section
  }

  const progress = el("div", "lc-progress")
  progress.dataset.tone = sum.failed > 0 ? "bad" : sum.passed === sum.total ? "good" : "accent"
  const bar = el("span")
  bar.style.width = `${Math.round((sum.passed / sum.total) * 100)}%`
  progress.appendChild(bar)
  section.appendChild(progress)

  const errBox = el("div", "lc-explain-box")
  errBox.dataset.tone = "bad"
  errBox.setAttribute("role", "alert")
  errBox.hidden = true
  section.appendChild(errBox)

  const canEdit = Boolean(options.onTaskUpdated && !isTerminalTaskStatus(task.status) && !task.claimActive)
  if (!isTerminalTaskStatus(task.status) && task.claimActive && task.claim) {
    section.appendChild(
      el("p", "lc-small-print", `Checklist updates stay fenced while actively claimed by ${task.claim.sessionId.slice(0, 14)}.`),
    )
  }

  const ul = el("ul", "lc-row-list")
  task.verification.forEach((item, idx) => {
    const checkIndex = idx + 1
    const li = el("li", "lc-row check-item-row")
    li.dataset.verificationIndex = String(checkIndex)

    const main = el("div", "lc-row-main")
    main.appendChild(el("span", "lc-row-name", `${checkIndex}. ${item.check}`))
    if (item.comment) main.appendChild(el("span", "lc-small-print", item.comment))
    if (item.revision || item.updatedAt) {
      const meta = el("div", "check-meta")
      if (item.revision) meta.appendChild(makeMetaChip(item.revision.slice(0, 12), undefined, "Rev"))
      if (item.updatedAt) meta.appendChild(el("span", "lc-row-detail", formatTimestamp(item.updatedAt)))
      main.appendChild(meta)
    }

    if (canEdit) {
      const controls = el("div", "chip-row check-edit-row")
      let noteOpen = false
      const noteWrap = el("div", "check-note-wrap")
      noteWrap.hidden = true
      const noteInput = el("input", "lc-input")
      noteInput.type = "text"
      noteInput.maxLength = 1000
      noteInput.placeholder = "Optional evidence or comment for this check…"
      noteInput.value = item.comment ?? ""
      noteWrap.appendChild(noteInput)

      const buttons: HTMLButtonElement[] = []
      const runUpdate = (nextStatus: VerificationStatus): void => {
        errBox.hidden = true
        for (const b of buttons) b.disabled = true
        const comment = noteOpen ? noteInput.value.trim() : undefined
        void updateTaskVerification(task.id, {
          index: checkIndex,
          status: nextStatus,
          ...(comment !== undefined ? { comment } : {}),
        }).then((res) => {
          for (const b of buttons) b.disabled = false
          if (!res.ok) {
            errBox.replaceChildren(el("p", "note-body", res.detail))
            errBox.hidden = false
            return
          }
          options.onTaskUpdated?.(res.detail, `Marked check #${checkIndex} ${nextStatus} on ${task.shortId}`)
        })
      }

      const choices: readonly (readonly [VerificationStatus, string])[] = [
        ["passed", "Pass"],
        ["failed", "Fail"],
        ["skipped", "Skip"],
        ...(item.status !== "pending" ? ([["pending", "Reset"]] as const) : []),
      ]
      for (const [statusVal, label] of choices) {
        if (statusVal === item.status) continue
        const btn = el("button", "lc-button lc-button-small", label)
        btn.type = "button"
        btn.dataset.verifyStatus = statusVal
        btn.addEventListener("click", () => runUpdate(statusVal))
        buttons.push(btn)
        controls.appendChild(btn)
      }

      const noteToggle = el("button", "lc-text-button lc-small-print", item.comment ? "Edit note" : "+ Note")
      noteToggle.type = "button"
      noteToggle.addEventListener("click", () => {
        noteOpen = !noteOpen
        noteWrap.hidden = !noteOpen
        if (noteOpen) noteInput.focus()
      })
      controls.appendChild(noteToggle)
      main.appendChild(controls)
      main.appendChild(noteWrap)
    }

    li.appendChild(main)
    const tag = el("span", `lc-telemetry-tag ${telemetryClassForVerification(item.status)}`)
    tag.appendChild(el("span", "lc-telemetry-led"))
    tag.appendChild(document.createTextNode(item.status))
    li.appendChild(tag)
    ul.appendChild(li)
  })
  section.appendChild(ul)
  return section
}
