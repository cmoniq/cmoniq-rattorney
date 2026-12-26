import { el } from "./element.js"
import type { FilterState } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import type { PageElements } from "./page-elements.js"
import { renderTaskDetailDrawer } from "./render-drawer.js"
import type { TaskDetailResponse } from "./types.js"

export interface DetailDrawerController {
  readonly open: (taskId: string, captureTrigger?: boolean) => Promise<void>
  readonly close: () => void
  readonly isOpen: () => boolean
}

/** Manage the read-only task detail drawer lifecycle, focus return, and fetch sequencing. */
export function createDetailDrawerController(
  dom: PageElements,
  state: FilterState,
  onStateChange: () => void,
  launcher?: TaskLaunchController,
): DetailDrawerController {
  let detailRequestSeq = 0
  let lastTriggerEl: HTMLElement | null = null

  const isOpen = (): boolean => dom.detailDrawer.dataset.open === "true"

  const close = (): void => {
    state.selectedTaskId = ""
    dom.detailDrawer.dataset.open = "false"
    dom.detailDrawer.setAttribute("aria-hidden", "true")
    dom.detailBackdrop.hidden = true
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
    dom.detailBackdrop.hidden = false
    dom.detailDrawer.dataset.open = "true"
    dom.detailDrawer.setAttribute("aria-hidden", "false")
    dom.drawerHeadBadges.replaceChildren()
    dom.drawerTitle.textContent = "Loading task…"
    dom.drawerBody.replaceChildren(el("p", "lc-small-print", `Fetching ${taskId}…`))
    onStateChange()

    const seq = ++detailRequestSeq
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store" })
      if (seq !== detailRequestSeq) return
      const payload = (await res.json()) as TaskDetailResponse & { detail?: string }
      if (!res.ok) {
        dom.drawerTitle.textContent = "Task unavailable"
        dom.drawerBody.replaceChildren(el("p", "lc-small-print", payload.detail || `HTTP ${res.status}`))
        return
      }
      if (payload.launcher) launcher?.setLauncher(payload.launcher)
      renderTaskDetailDrawer(
        dom.drawerHeadBadges,
        dom.drawerTitle,
        dom.drawerBody,
        payload.task,
        (nextId) => {
          void open(nextId, false)
        },
        payload.cockpits ?? {},
        launcher,
      )
    } catch (err) {
      if (seq !== detailRequestSeq) return
      dom.drawerTitle.textContent = "Failed to load task"
      dom.drawerBody.replaceChildren(el("p", "lc-small-print", err instanceof Error ? err.message : String(err)))
    }
  }

  dom.drawerCloseBtn.addEventListener("click", close)
  dom.detailBackdrop.addEventListener("click", close)

  return { open, close, isOpen }
}
