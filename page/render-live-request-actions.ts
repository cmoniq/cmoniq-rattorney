import { closeLiveRequest, replyToLiveSession, sendLiveSessionMessage } from "./action-client.js"
import { el, makeMetaChip } from "./element.js"
import { formatLocalLiveBadge, primarySessionAction, type LiveRequestItem } from "./render-request-ticket.js"

export interface LiveRequestActionCallbacks {
  readonly onRequestClosed?: (req: LiveRequestItem, kind: "accepted" | "superseded") => void
  readonly onLoadSession?: (sessionId: string, highlightRequestId?: string) => void
  readonly onFocusSession?: (sessionId: string, ide?: string) => void
  readonly onResumeSession?: (sessionId: string, ide?: string) => void
  readonly onSelectTask?: (taskId: string) => void
  readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
}

function copyText(text: string, onToast?: (message: string, tone?: "good" | "bad" | "accent") => void): void {
  if (!navigator.clipboard?.writeText) {
    onToast?.("Clipboard unavailable in this browser context.", "bad")
    return
  }
  void navigator.clipboard.writeText(text).then(
    () => onToast?.("Copied reply to clipboard", "good"),
    () => onToast?.("Could not copy to clipboard", "bad"),
  )
}

/**
 * Render the focused `Respond & Resolve` card inside the Live Request Drawer (`SRQ-RAT-212`, `SRQ-RAT-214`, `SRQ-RAT-216`).
 * Adapts honestly to local live session capabilities from `ide-adapter`:
 * - Live message capable (`opencode`, `codex`): direct live send/queue (`POST /api/sessions/:id/message`) + focus/attach
 * - Running foreground TUI/GUI without live IPC (`claude-code`, `antigravity`): `Focus window` / `Attach session` + `Copy reply` (never silently forks)
 * - Stopped session: stopped-session terminal reply resume (`POST /api/launch/session`) + `Copy reply` + `Open terminal`
 */
export function renderLiveRequestRespondCard(
  req: LiveRequestItem,
  callbacks: LiveRequestActionCallbacks,
): HTMLElement {
  const ctrl = req.localControl
  const card = el("section", "lc-card is-compact live-respond-card lc-attn-primary")
  card.dataset.tone = req.phase === "judgement-needed" ? "warn" : req.needsAttention ? "bad" : "accent"
  card.dataset.liveRespond = req.id

  const head = el("div", "drawer-section-head")
  head.appendChild(el("strong", "", req.needsAttention ? "Provide what is needed" : "Session & Request Actions"))
  const headChips = el("div", "chip-row")
  const liveBadge = formatLocalLiveBadge(ctrl)
  if (liveBadge) headChips.appendChild(makeMetaChip(liveBadge.label, liveBadge.tone))
  if (req.ide) headChips.appendChild(makeMetaChip(req.ide, "accent"))
  if (headChips.childElementCount > 0) head.appendChild(headChips)
  card.appendChild(head)

  const errBox = el("div", "lc-explain-box")
  errBox.dataset.tone = "bad"
  errBox.setAttribute("role", "alert")
  errBox.hidden = true
  card.appendChild(errBox)

  // 1. Reply / Focus / Attach controls adapted to local live session state
  if (req.ide) {
    const replyField = el("div", "lc-field")
    const replyLbl = el("label", "lc-field-label", `Reply to ${req.ide} session`)
    replyLbl.setAttribute("for", "live-request-reply-input")
    replyField.appendChild(replyLbl)

    const replyArea = el("textarea", "lc-input composer-extra-textarea")
    replyArea.id = "live-request-reply-input"
    replyArea.rows = 2
    replyArea.placeholder =
      req.phase === "judgement-needed"
        ? "Optional follow-up instruction if you want the session to continue…"
        : "Type your answer or choice (e.g. Option A — proceed with …)…"
    replyField.appendChild(replyArea)
    card.appendChild(replyField)

    const replyRow = el("div", "chip-row")
    const preferSendPrimary = req.phase !== "judgement-needed"
    const focusInfo = primarySessionAction(req.ide, ctrl)

    if (ctrl?.canMessage) {
      const liveLabel = ctrl.messageKind === "codex-queue" ? "Queue to Codex" : `Send live to ${req.ide}`
      const liveBtn = el("button", `lc-button lc-button-small${preferSendPrimary ? " lc-button-primary" : ""}`, liveLabel)
      liveBtn.type = "button"
      liveBtn.dataset.action = "live-send-direct"
      liveBtn.addEventListener("click", () => {
        const text = replyArea.value.trim()
        if (!text) {
          errBox.replaceChildren(el("p", "note-body", "Enter a reply first to send directly to the session."))
          errBox.hidden = false
          replyArea.focus()
          return
        }
        errBox.hidden = true
        liveBtn.disabled = true
        void sendLiveSessionMessage(req.session, text, req.ide).then((res) => {
          liveBtn.disabled = false
          if (!res.ok) {
            errBox.replaceChildren(el("p", "note-body", res.detail))
            errBox.hidden = false
            return
          }
          replyArea.value = ""
          callbacks.onToast?.(res.detail, "good")
        })
      })
      replyRow.appendChild(liveBtn)

      if (focusInfo?.kind === "focus" && callbacks.onFocusSession) {
        const focusBtn = el("button", "lc-button lc-button-small", focusInfo.label)
        focusBtn.type = "button"
        focusBtn.dataset.action = "live-focus-session"
        focusBtn.addEventListener("click", () => callbacks.onFocusSession?.(req.session, req.ide))
        replyRow.appendChild(focusBtn)
      }
    } else if (ctrl?.running) {
      if (focusInfo?.kind === "focus" && callbacks.onFocusSession) {
        const focusBtn = el(
          "button",
          `lc-button lc-button-small${preferSendPrimary ? " lc-button-primary" : ""}`,
          focusInfo.label,
        )
        focusBtn.type = "button"
        focusBtn.dataset.action = "live-focus-session"
        focusBtn.addEventListener("click", () => callbacks.onFocusSession?.(req.session, req.ide))
        replyRow.appendChild(focusBtn)
      }
    } else {
      const sendBtn = el(
        "button",
        `lc-button lc-button-small${preferSendPrimary ? " lc-button-primary" : ""}`,
        `Send reply in ${req.ide}`,
      )
      sendBtn.type = "button"
      sendBtn.dataset.action = "live-send-reply"
      sendBtn.addEventListener("click", () => {
        const text = replyArea.value.trim()
        if (!text) {
          errBox.replaceChildren(el("p", "note-body", "Enter a reply first, or click Open terminal to attach without a message."))
          errBox.hidden = false
          replyArea.focus()
          return
        }
        errBox.hidden = true
        sendBtn.disabled = true
        void replyToLiveSession(req.session, req.ide, text).then((res) => {
          sendBtn.disabled = false
          if (!res.ok) {
            errBox.replaceChildren(el("p", "note-body", res.detail))
            errBox.hidden = false
            return
          }
          replyArea.value = ""
          callbacks.onToast?.(`Sent reply to ${res.label} (${res.terminal})`, "good")
        })
      })
      replyRow.appendChild(sendBtn)
    }

    const copyBtn = el("button", "lc-button lc-button-small", "Copy reply")
    copyBtn.type = "button"
    copyBtn.addEventListener("click", () => {
      const text = replyArea.value.trim()
      if (!text) {
        errBox.replaceChildren(el("p", "note-body", "Type a reply to copy into an already-open IDE window."))
        errBox.hidden = false
        replyArea.focus()
        return
      }
      errBox.hidden = true
      copyText(text, callbacks.onToast)
    })
    replyRow.appendChild(copyBtn)

    if (!ctrl?.running && callbacks.onResumeSession) {
      const openBtn = el("button", "lc-button lc-button-small", "Open terminal")
      openBtn.type = "button"
      openBtn.addEventListener("click", () => callbacks.onResumeSession?.(req.session, req.ide))
      replyRow.appendChild(openBtn)
    }
    card.appendChild(replyRow)

    const hintText = ctrl?.canMessage
      ? ctrl.messageKind === "codex-queue"
        ? "Queues your reply directly onto the existing Codex thread via `codex queue --resume`."
        : "Sends your reply directly to the OpenCode background daemon without opening a new terminal."
      : ctrl?.running
        ? ctrl.unsupportedMessageReason ??
          "Session is running locally; focus the open window and paste your copied reply, or conclude the request below."
        : "Spawns a terminal resuming this stopped session with your reply. If the interactive window is already open, use Copy reply or conclude the request below."
    card.appendChild(el("p", "lc-small-print composer-empty-note", hintText))
  }

  // 2. Conclude / Accept / Dismiss open live request directly in rattorney
  const concludeWrap = el("div", "live-conclude-block")
  const reasonField = el("div", "lc-field")
  const reasonLbl = el("label", "lc-field-label", "Or conclude request in Rattorney (optional note)")
  reasonLbl.setAttribute("for", "live-request-close-reason")
  reasonField.appendChild(reasonLbl)
  const reasonInput = el("input", "lc-input")
  reasonInput.id = "live-request-close-reason"
  reasonInput.type = "text"
  reasonInput.maxLength = 400
  reasonInput.placeholder =
    req.phase === "judgement-needed"
      ? "e.g. Approved after review"
      : "e.g. Handled in another session / no longer needed"
  reasonField.appendChild(reasonInput)
  concludeWrap.appendChild(reasonField)

  const concludeRow = el("div", "chip-row")
  const acceptBtn = el(
    "button",
    `lc-button lc-button-small${req.phase === "judgement-needed" ? " lc-button-primary" : ""}`,
    "Accept request",
  )
  acceptBtn.type = "button"
  acceptBtn.dataset.action = "live-accept-request"

  const dismissBtn = el("button", "lc-button lc-button-small", "Dismiss / Supersede")
  dismissBtn.type = "button"
  dismissBtn.dataset.action = "live-dismiss-request"

  const runClose = (kind: "accepted" | "superseded"): void => {
    errBox.hidden = true
    acceptBtn.disabled = true
    dismissBtn.disabled = true
    const reason = reasonInput.value.trim() || undefined
    void closeLiveRequest(req.id, { kind, ...(reason ? { reason } : {}) }).then((res) => {
      acceptBtn.disabled = false
      dismissBtn.disabled = false
      if (!res.ok) {
        errBox.replaceChildren(el("p", "note-body", res.detail))
        errBox.hidden = false
        return
      }
      callbacks.onRequestClosed?.(req, kind)
    })
  }
  acceptBtn.addEventListener("click", () => runClose("accepted"))
  dismissBtn.addEventListener("click", () => runClose("superseded"))

  concludeRow.appendChild(acceptBtn)
  concludeRow.appendChild(dismissBtn)
  if (callbacks.onLoadSession) {
    const timelineBtn = el("button", "lc-button lc-button-small", "Timeline")
    timelineBtn.type = "button"
    timelineBtn.addEventListener("click", () => callbacks.onLoadSession?.(req.session, req.id))
    concludeRow.appendChild(timelineBtn)
  }
  if (req.taskId && req.taskShortId && callbacks.onSelectTask) {
    const taskBtn = el("button", "lc-button lc-button-small", `Task ${req.taskShortId}`)
    taskBtn.type = "button"
    taskBtn.addEventListener("click", () => callbacks.onSelectTask?.(req.taskId!))
    concludeRow.appendChild(taskBtn)
  }
  concludeWrap.appendChild(concludeRow)
  card.appendChild(concludeWrap)

  return card
}
