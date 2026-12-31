import { buildActionHeaders, readActionJson } from "./action-client.js"
import { el } from "./element.js"
import type { TaskDetailResponse, TaskHandoffActor } from "./types.js"

export interface HandoffActionPayload {
  readonly to: TaskHandoffActor
  readonly summary: string
  readonly host?: string
  readonly after?: string
  readonly note?: string
  readonly status?: "open" | "backlog" | "blocked"
}

export type HandoffMutationResult =
  | { readonly ok: true; readonly detail: TaskDetailResponse }
  | { readonly ok: false; readonly status: number; readonly detail: string }

function readCsrfToken(): string {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return ""
  const meta = document.querySelector<HTMLMetaElement>('meta[name="rattorney-csrf"]')
  return meta?.content?.trim() ?? ""
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  return false
}

/** Render a compact copyable CLI command row inside a disclosure or read-only section. */
export function makeCliCopyRow(
  label: string,
  command: string,
  onToast?: (message: string, tone?: "good" | "bad" | "accent") => void,
): HTMLElement {
  const row = el("div", "cli-copy-row")
  const textCol = el("div", "cli-copy-main")
  textCol.appendChild(el("span", "lc-small-print", label))
  textCol.appendChild(el("code", "lc-mono cli-copy-code", command))
  row.appendChild(textCol)
  const copyBtn = el("button", "lc-button lc-button-small", "Copy")
  copyBtn.type = "button"
  copyBtn.addEventListener("click", () => {
    void copyText(command).then((copied) => {
      onToast?.(copied ? `Copied: ${label}` : command, copied ? "good" : "accent")
    })
  })
  row.appendChild(copyBtn)
  return row
}

/** Submit `POST /api/tasks/:id/handoff` with per-server CSRF token (`SRQ-RAT-214`). */
export async function submitTaskHandoff(
  taskId: string,
  payload: HandoffActionPayload,
): Promise<HandoffMutationResult> {
  const csrf = readCsrfToken()
  if (!csrf) {
    return { ok: false, status: 403, detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/handoff`, {
      method: "POST",
      headers: buildActionHeaders(csrf),
      body: JSON.stringify(payload),
    })
    const parsed = await readActionJson<Partial<TaskDetailResponse> & { ok?: boolean; detail?: string }>(res)
    if (!parsed.ok) return { ok: false, status: parsed.status, detail: parsed.detail }
    const body = parsed.data
    if (!res.ok || !body.ok || !body.task) {
      return { ok: false, status: res.status, detail: body.detail || `Handoff failed (HTTP ${res.status}).` }
    }
    return { ok: true, detail: body as TaskDetailResponse }
  } catch (err) {
    return { ok: false, status: 0, detail: err instanceof Error ? err.message : String(err) }
  }
}

/** Submit `DELETE /api/tasks/:id/handoff` with per-server CSRF token (`SRQ-RAT-214`). */
export async function clearTaskHandoff(taskId: string): Promise<HandoffMutationResult> {
  const csrf = readCsrfToken()
  if (!csrf) {
    return { ok: false, status: 403, detail: "Missing CSRF token — reload the page and try again." }
  }
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/handoff`, {
      method: "DELETE",
      headers: buildActionHeaders(csrf, false),
    })
    const parsed = await readActionJson<Partial<TaskDetailResponse> & { ok?: boolean; detail?: string }>(res)
    if (!parsed.ok) return { ok: false, status: parsed.status, detail: parsed.detail }
    const body = parsed.data
    if (!res.ok || !body.ok || !body.task) {
      return { ok: false, status: res.status, detail: body.detail || `Clear handoff failed (HTTP ${res.status}).` }
    }
    return { ok: true, detail: body as TaskDetailResponse }
  } catch (err) {
    return { ok: false, status: 0, detail: err instanceof Error ? err.message : String(err) }
  }
}
