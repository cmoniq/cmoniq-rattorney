import type { ConflictKeepChoice } from "./action-client.js"
import { el, formatTimestamp, makeMetaChip } from "./element.js"
import { makeCliCopyRow } from "./handoff-client.js"
import type { ParkedConflictSummary } from "./render-backend.js"
import { appendConflictDecisionContext } from "./render-decision-context.js"

/** Render parked offline conflicts with remote-vs-local diff context, 1-click resolution, and copyable CLI fallback (`SRQ-RAT-214`). */
export function renderConflictsInspector(
  conflicts: readonly ParkedConflictSummary[],
  onSelectTask?: (taskId: string) => void,
  onResolve?: (conflictId: string, keep: ConflictKeepChoice, buttons: HTMLButtonElement[], errorBox: HTMLElement) => void,
  onToast?: (message: string, tone?: "good" | "bad" | "accent") => void,
  onInspectConflict?: (conflict: ParkedConflictSummary) => void,
  nowMs: number = Date.now(),
): HTMLDetailsElement {
  const fold = el("details", "lc-fold-card")
  fold.open = true
  fold.appendChild(el("summary", "", `Parked offline conflicts (${conflicts.length})`))
  const body = el("div", "lc-fold-card-body conflict-list")
  const errorBox = el("div", "lc-explain-box")
  errorBox.dataset.tone = "bad"
  errorBox.setAttribute("role", "alert")
  errorBox.hidden = true
  body.appendChild(errorBox)

  for (const item of conflicts) {
    const card = el("div", "lc-card is-compact conflict-item")
    card.dataset.tone = "warn"
    card.dataset.conflictId = item.conflictId
    const head = el("div", "lc-card-head")
    const left = el("div", "chip-row")
    left.appendChild(makeMetaChip(item.db, "warn"))
    left.appendChild(el("strong", "", item.title ?? item.shortId ?? item.recordId))
    if (item.shortId) left.appendChild(el("span", "lc-mono", item.shortId))
    head.appendChild(left)
    const right = el("div", "chip-row")
    if (onInspectConflict) {
      const diffBtn = el("button", "lc-text-button", "Inspect diff")
      diffBtn.type = "button"
      diffBtn.dataset.action = "conflict-inspect-diff"
      diffBtn.addEventListener("click", () => onInspectConflict(item))
      right.appendChild(diffBtn)
    }
    if (item.db === "tasks" && onSelectTask) {
      const openBtn = el("button", "lc-text-button", "Inspect task")
      openBtn.type = "button"
      openBtn.addEventListener("click", () => onSelectTask(item.recordId))
      right.appendChild(openBtn)
    }
    right.appendChild(el("span", "lc-small-print", formatTimestamp(item.at)))
    head.appendChild(right)
    card.appendChild(head)

    appendConflictDecisionContext(left, card, item, nowMs)
    if (item.session) {
      card.appendChild(el("p", "lc-small-print", `${item.reason} · session ${item.session}`))
    }
    if (onResolve) {
      const actionRow = el("div", "chip-row")
      const preferRemote = Boolean(item.diff?.remoteClosed && item.diff?.metadataOnlyLocal)
      const keepRemoteBtn = el(
        "button",
        `lc-button lc-button-small${preferRemote ? " lc-button-primary" : ""}`,
        "Keep remote",
      )
      keepRemoteBtn.type = "button"
      keepRemoteBtn.dataset.action = "conflict-keep-remote"
      const keepLocalBtn = el("button", "lc-button lc-button-small", "Keep local")
      keepLocalBtn.type = "button"
      keepLocalBtn.dataset.action = "conflict-keep-local"
      const btns = [keepRemoteBtn, keepLocalBtn]
      keepRemoteBtn.addEventListener("click", () => onResolve(item.conflictId, "remote", btns, errorBox))
      keepLocalBtn.addEventListener("click", () => onResolve(item.conflictId, "local", btns, errorBox))
      actionRow.appendChild(keepRemoteBtn)
      actionRow.appendChild(keepLocalBtn)
      card.appendChild(actionRow)
    }
    const cliFold = el("details", "lc-disclosure")
    cliFold.appendChild(el("summary", "", "CLI commands"))
    const cliBody = el("div", "lc-disclosure-body cli-copy-list")
    cliBody.appendChild(makeCliCopyRow("Keep remote version", item.resolveCommand, onToast))
    cliBody.appendChild(makeCliCopyRow("Keep local version", item.keepCommand, onToast))
    cliFold.appendChild(cliBody)
    card.appendChild(cliFold)
    body.appendChild(card)
  }
  fold.appendChild(body)
  return fold
}
