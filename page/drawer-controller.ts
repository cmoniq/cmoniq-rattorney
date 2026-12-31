import { el, makeLoadingState } from "./element.js"
import type { FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import type { PageElements } from "./page-elements.js"
import { renderTaskDetailDrawer } from "./render-drawer.js"
import type { LiveSessionGroup } from "./render-request-ticket.js"
import type { TaskDetailResponse, SiblingCockpits } from "./types.js"

export interface DetailDrawerCallbacks {
  readonly onOpenSession?: (sessionId: string, cockpits: SiblingCockpits) => void
  readonly onViewInLive?: (sessionId: string) => void
  readonly onResumeSession?: (sessionId: string, ide?: string) => void
  readonly getLiveSession?: (sessionId: string) => LiveSessionGroup | undefined
  readonly onTaskMutated?: (detail: TaskDetailResponse, message: string) => void
  readonly getKnownHosts?: () => readonly string[]
  readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
}

export interface DetailDrawerController {
  readonly open: (taskId: string, captureTrigger?: boolean) => Promise<void>
  readonly openCustom: (
    render: (headBadges: HTMLElement, titleEl: HTMLElement, bodyEl: HTMLElement) => void,
    options?: { readonly preserve?: "incident" | "session" },
  ) => void
  readonly close: () => void
  readonly isOpen: () => boolean
  readonly rerender: () => void
}

/** Manage the task detail drawer lifecycle, focus return, narrow handoff updates, and fetch sequencing. */
export function createDetailDrawerController(
  dom: PageElements,
  state: FilterState,
  onStateChange: () => void,
  launcher?: TaskLaunchController,
  callbacks: DetailDrawerCallbacks = {},
): DetailDrawerController {
  let detailRequestSeq = 0
  let lastTriggerEl: HTMLElement | null = null
  let lastPayload: TaskDetailResponse | null = null

  const isOpen = (): boolean => dom.detailDrawer.dataset.open === "true"

  const rerender = (): void => {
    if (!isOpen() || !lastPayload) return
    const cockpits = lastPayload.cockpits ?? {}
    const claimSid = lastPayload.task.claim?.sessionId
    const liveSession = claimSid ? callbacks.getLiveSession?.(claimSid) : undefined
    renderTaskDetailDrawer(
      dom.drawerHeadBadges,
      dom.drawerTitle,
      dom.drawerBody,
      lastPayload.task,
      (nextId) => {
        void open(nextId, false)
      },
      cockpits,
      launcher,
      {
        ...(lastPayload.localHost ? { localHost: lastPayload.localHost } : {}),
        ...(callbacks.getKnownHosts ? { knownHosts: callbacks.getKnownHosts() } : {}),
        ...(liveSession ? { liveSession } : {}),
        ...(callbacks.onOpenSession ? { onOpenSession: (sid) => callbacks.onOpenSession?.(sid, cockpits) } : {}),
        ...(callbacks.onViewInLive ? { onViewInLive: callbacks.onViewInLive } : {}),
        ...(callbacks.onResumeSession ? { onResumeSession: callbacks.onResumeSession } : {}),
        onTaskUpdated: (detail, message) => {
          lastPayload = detail
          if (detail.localHost) launcher?.setLocalHost(detail.localHost)
          if (detail.launcher) launcher?.setLauncher(detail.launcher)
          rerender()
          callbacks.onTaskMutated?.(detail, message)
        },
        ...(callbacks.onToast ? { onToast: callbacks.onToast } : {}),
      },
    )
  }

  const close = (): void => {
    state.selectedTaskId = ""
    state.selectedIncidentId = ""
    state.selectedSessionId = ""
    lastPayload = null
    dom.detailDrawer.dataset.open = "false"
    dom.detailDrawer.setAttribute("aria-hidden", "true")
    dom.detailBackdrop.hidden = true
    document.body.classList.remove("has-detail-drawer")
    onStateChange()
    if (lastTriggerEl && lastTriggerEl.isConnected) lastTriggerEl.focus()
    lastTriggerEl = null
  }

  const open = async (taskId: string, captureTrigger = true): Promise<void> => {
    if (
      captureTrigger &&
      document.activeElement instanceof HTMLElement &&
      !dom.detailDrawer.contains(document.activeElement)
    ) {
      lastTriggerEl = document.activeElement
    }
    state.selectedTaskId = taskId
    state.selectedIncidentId = ""
    state.selectedSessionId = ""
    dom.detailBackdrop.hidden = false
    dom.detailDrawer.dataset.open = "true"
    dom.detailDrawer.setAttribute("aria-hidden", "false")
    document.body.classList.add("has-detail-drawer")
    dom.drawerHeadBadges.replaceChildren()
    dom.drawerTitle.textContent = "Loading task…"
    dom.drawerBody.setAttribute("aria-busy", "true")
    dom.drawerBody.replaceChildren(makeLoadingState(`Loading task ${taskId}…`))
    onStateChange()

    const seq = ++detailRequestSeq
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store" })
      if (seq !== detailRequestSeq) return
      const payload = (await res.json()) as TaskDetailResponse & { detail?: string }
      dom.drawerBody.removeAttribute("aria-busy")
      if (!res.ok) {
        dom.drawerTitle.textContent = "Task unavailable"
        dom.drawerBody.replaceChildren(el("p", "lc-small-print", payload.detail || `HTTP ${res.status}`))
        return
      }
      if (payload.localHost) launcher?.setLocalHost(payload.localHost)
      if (payload.launcher) launcher?.setLauncher(payload.launcher)
      lastPayload = payload
      rerender()
    } catch (err) {
      if (seq !== detailRequestSeq) return
      dom.drawerBody.removeAttribute("aria-busy")
      dom.drawerTitle.textContent = "Failed to load task"
      dom.drawerBody.replaceChildren(el("p", "lc-small-print", err instanceof Error ? err.message : String(err)))
    }
  }

  const openCustom = (
    render: (headBadges: HTMLElement, titleEl: HTMLElement, bodyEl: HTMLElement) => void,
    options?: { readonly preserve?: "incident" | "session" },
  ): void => {
    if (
      document.activeElement instanceof HTMLElement &&
      !dom.detailDrawer.contains(document.activeElement)
    ) {
      lastTriggerEl = document.activeElement
    }
    detailRequestSeq += 1
    state.selectedTaskId = ""
    if (options?.preserve !== "incident") state.selectedIncidentId = ""
    if (options?.preserve !== "session") state.selectedSessionId = ""
    lastPayload = null
    dom.detailBackdrop.hidden = false
    dom.detailDrawer.dataset.open = "true"
    dom.detailDrawer.setAttribute("aria-hidden", "false")
    document.body.classList.add("has-detail-drawer")
    render(dom.drawerHeadBadges, dom.drawerTitle, dom.drawerBody)
    onStateChange()
  }

  dom.drawerCloseBtn.addEventListener("click", close)
  dom.detailBackdrop.addEventListener("click", close)

  return { open, openCustom, close, isOpen, rerender }
}
