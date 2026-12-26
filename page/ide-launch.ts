import { el, makeMetaChip } from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import type { LaunchIdeId, LauncherInfo, LaunchTaskResponse, TaskDetail } from "./types.js"

/** Browser controller wiring CSRF-protected `POST /api/launch` calls and toast feedback. */
export interface TaskLaunchController {
  getLauncher(): LauncherInfo | undefined
  setLauncher(info: LauncherInfo | undefined): void
  launch(taskId: string, shortId: string, ide: LaunchIdeId, button?: HTMLButtonElement): Promise<void>
  showToast(message: string, tone?: "good" | "bad" | "accent"): void
}

function readCsrfNonce(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="rattorney-csrf"]')
  return meta?.content.trim() ?? ""
}

/** Create the shared launcher controller for ticket cards and the task detail drawer. */
export function createTaskLaunchController(toastEl: HTMLElement): TaskLaunchController {
  let launcherInfo: LauncherInfo | undefined
  let toastTimer: number | undefined

  const showToast = (message: string, tone: "good" | "bad" | "accent" = "accent"): void => {
    toastEl.textContent = message
    toastEl.dataset.tone = tone
    toastEl.hidden = false
    if (toastTimer !== undefined) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true
      toastTimer = undefined
    }, 5000)
  }

  const launch = async (
    taskId: string,
    shortId: string,
    ide: LaunchIdeId,
    button?: HTMLButtonElement,
  ): Promise<void> => {
    const csrfNonce = readCsrfNonce()
    if (!csrfNonce) {
      showToast("Session launcher unavailable: reload the page to obtain a fresh CSRF nonce.", "bad")
      return
    }
    const previousLabel = button?.textContent ?? ""
    if (button) {
      button.disabled = true
      button.dataset.loading = "true"
      button.textContent = "Starting…"
    }
    try {
      const res = await fetch("/api/launch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfNonce,
        },
        body: JSON.stringify({ taskId, ide }),
      })
      const payload = (await res.json()) as Partial<LaunchTaskResponse> & {
        error?: string
        detail?: string
        recovery?: string
      }
      if (!res.ok || !payload.ok) {
        const msg = [payload.detail || `Launch failed (HTTP ${res.status})`, payload.recovery]
          .filter(Boolean)
          .join(" — ")
        showToast(msg, "bad")
        return
      }
      const cwdTail = payload.cwd ? payload.cwd.split("/").filter(Boolean).slice(-2).join("/") : ""
      const label = payload.label || ide
      showToast(`Started ${label} for ${payload.shortId ?? shortId}${cwdTail ? ` in ${cwdTail}` : ""}`, "good")
    } catch (err) {
      showToast(`Launch failed: ${err instanceof Error ? err.message : String(err)}`, "bad")
    } finally {
      if (button) {
        button.disabled = false
        delete button.dataset.loading
        button.textContent = previousLabel
      }
    }
  }

  return {
    getLauncher: () => launcherInfo,
    setLauncher: (info) => {
      launcherInfo = info
    },
    launch,
    showToast,
  }
}

/**
 * Render consistent Ligne Claire IDE launch buttons for a task.
 * Returns `undefined` when launching is disabled or no IDE entries are configured.
 */
export function renderIdeLaunchRow(
  taskId: string,
  shortId: string,
  controller: TaskLaunchController | undefined,
  variant: "compact" | "drawer",
): HTMLElement | undefined {
  const info = controller?.getLauncher()
  if (!controller || !info || !info.enabled || info.ides.length === 0) return undefined

  const row = el("div", variant === "compact" ? "ticket-launch-row" : "chip-row launch-row")
  if (variant === "compact") {
    row.appendChild(el("span", "lc-group-label", "Start"))
  }

  for (const ide of info.ides) {
    const label = variant === "compact" ? ide.shortLabel : ide.label
    const btn = el("button", "lc-button lc-button-small launch-ide-btn", label)
    btn.type = "button"
    btn.dataset.ide = ide.id
    btn.disabled = !ide.available || !info.terminal
    const reason = !info.terminal
      ? "No supported terminal emulator detected on this host"
      : !ide.available
        ? `${ide.label} binary not found on PATH`
        : `Start ${shortId} in ${ide.label} (${info.terminal})`
    btn.title = reason
    btn.setAttribute("aria-label", `Start ${shortId} in ${ide.label}`)
    btn.addEventListener("click", (event) => {
      event.stopPropagation()
      void controller.launch(taskId, shortId, ide.id, btn)
    })
    row.appendChild(btn)
  }

  return row
}

/** Render the "Start Session" action panel at the top of the task detail drawer for active tasks. */
export function renderDrawerLaunchSection(
  task: TaskDetail,
  controller: TaskLaunchController | undefined,
): HTMLElement | undefined {
  if (isTerminalTaskStatus(task.status)) return undefined
  const row = renderIdeLaunchRow(task.id, task.shortId, controller, "drawer")
  if (!row) return undefined

  const section = el("section", "drawer-section")
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", "Start Session"))
  const worktreeHint = task.claim?.worktree ?? task.delivery?.worktree ?? task.worktree
  head.appendChild(makeMetaChip(worktreeHint ? "Worktree" : "Project repo", worktreeHint ? "accent" : "open"))
  section.appendChild(head)

  const card = el("div", "lc-card is-compact")
  card.appendChild(row)
  const info = controller?.getLauncher()
  const terminalNote = info?.terminal
    ? `Opens a new ${info.terminal} window in ${worktreeHint ? "the task worktree" : "the project repository"} with an initial task prompt.`
    : "No supported terminal emulator was detected on PATH."
  card.appendChild(el("p", "lc-small-print launch-hint", terminalNote))
  section.appendChild(card)
  return section
}
