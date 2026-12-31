import {
  closeLiveRequest,
  dismissStaleLiveRequests,
  focusLiveSession,
  resolveParkedConflict,
  type ConflictKeepChoice,
} from "./action-client.js"
import type { DetailDrawerController } from "./drawer-controller.js"
import type { FilterState } from "./filters.js"
import { toQueuedTask, type TaskLaunchController } from "./ide-launch.js"
import type { BackendStatusController, ParkedConflictSummary } from "./render-backend.js"
import { renderConflictDrawer } from "./render-conflict-drawer.js"
import type { OverviewCallbacks } from "./render-overview.js"
import { renderIncidentDrawer, renderLiveRequestDrawer, renderMemoryDrawer } from "./render-record-drawer.js"
import type { LiveRequestItem } from "./render-request-ticket.js"
import { loadSessionIntoDrawer, resumeSessionInIdeClient } from "./render-session-drawer.js"
import type { LiveRequestsController } from "./requests-controller.js"
import type { SiblingCockpits, ViewMode } from "./types.js"

export interface CockpitActionDeps {
  readonly state: FilterState
  readonly drawer: DetailDrawerController
  readonly launcher: TaskLaunchController
  readonly liveRequests: LiveRequestsController
  readonly backendStatus: BackendStatusController
  readonly openQuotapus: () => void
  readonly openTasksPreset: (preset: "all" | "human" | "open" | "waiting" | "backlog") => void
  readonly setView: (mode: ViewMode) => void
  readonly refreshTasks: (force?: boolean) => Promise<void>
}

export interface CockpitActions {
  readonly focusSession: (sessionId: string, ide?: string) => void
  readonly resumeSession: (sessionId: string, ide?: string) => void
  readonly openSession: (sessionId: string, cockpits: SiblingCockpits, highlightId?: string) => void
  readonly openLiveSession: (sessionId: string) => void
  readonly openLiveRequestInDrawer: (req: LiveRequestItem, cockpits: SiblingCockpits) => void
  readonly openConflictInDrawer: (conflict: ParkedConflictSummary) => void
  readonly openMemoryInDrawer: (
    mem: Parameters<typeof renderMemoryDrawer>[3],
    allMemories: Parameters<typeof renderMemoryDrawer>[4],
  ) => void
  readonly buildOverviewCallbacks: (cockpits: SiblingCockpits) => OverviewCallbacks
}

/** Shared cockpit navigation & Option 1A in-UI resolution action handlers wired into main.ts. */
export function createCockpitActions(deps: CockpitActionDeps): CockpitActions {
  const showToast = (msg: string, tone: "good" | "bad" | "accent" = "accent"): void => deps.launcher.showToast(msg, tone)

  const focusSession = (sessionId: string, ide?: string): void => {
    void focusLiveSession(sessionId, ide).then((res) => {
      showToast(res.detail, res.ok ? "good" : "bad")
    })
  }

  const resumeSession = (sessionId: string, ide?: string): void => {
    void resumeSessionInIdeClient(sessionId, ide, showToast)
  }

  const openSession = (sessionId: string, cockpits: SiblingCockpits, highlightId?: string): void => {
    deps.state.selectedSessionId = sessionId
    void loadSessionIntoDrawer(
      deps.drawer,
      sessionId,
      cockpits,
      (id) => void deps.drawer.open(id, false),
      highlightId,
      resumeSession,
      focusSession,
    )
  }

  const openLiveSession = (sessionId: string): void => {
    if (deps.drawer.isOpen()) deps.drawer.close()
    deps.liveRequests.setFilterMode("all")
    deps.liveRequests.setSelectedSession(sessionId)
    deps.setView("requests")
  }

  const onRequestClosed = (req: LiveRequestItem, kind: "accepted" | "superseded"): void => {
    showToast(`${kind === "accepted" ? "Accepted" : "Dismissed"} live request "${req.title.slice(0, 48)}"`, "good")
    if (deps.drawer.isOpen()) deps.drawer.close()
    void deps.liveRequests.refresh(true)
  }

  const quickAcceptLiveRequest = (req: LiveRequestItem): void => {
    void closeLiveRequest(req.id, { kind: "accepted", reason: "accepted from Overview" }).then((res) => {
      if (!res.ok) {
        showToast(`Could not accept request: ${res.detail}`, "bad")
        return
      }
      onRequestClosed(req, "accepted")
    })
  }

  const dismissSingleLiveRequest = async (
    req: LiveRequestItem,
  ): Promise<{ readonly ok: boolean; readonly detail?: string }> => {
    const res = await closeLiveRequest(req.id, { kind: "superseded", reason: "dismissed stale request from Overview" })
    if (!res.ok) {
      showToast(`Could not dismiss request: ${res.detail}`, "bad")
      return { ok: false, detail: res.detail }
    }
    onRequestClosed(req, "superseded")
    return { ok: true }
  }

  const dismissStaleBatch = async (
    requests: readonly LiveRequestItem[],
  ): Promise<{ readonly ok: boolean; readonly detail?: string }> => {
    const ids = requests.map((r) => r.id)
    if (ids.length === 0) return { ok: true }
    const res = await dismissStaleLiveRequests(ids, "dismissed stale requests from Overview")
    if (!res.ok) {
      showToast(`Could not dismiss stale requests: ${res.detail}`, "bad")
      return { ok: false, detail: res.detail }
    }
    showToast(`Dismissed ${res.count} stale request${res.count === 1 ? "" : "s"}`, "good")
    if (deps.drawer.isOpen()) deps.drawer.close()
    await deps.liveRequests.refresh(true)
    return { ok: true }
  }

  const resolveConflictInline = (conflict: ParkedConflictSummary, keep: ConflictKeepChoice): void => {
    void resolveParkedConflict(conflict.conflictId, keep).then((res) => {
      if (!res.ok) {
        showToast(`Could not resolve conflict: ${res.detail}`, "bad")
        return
      }
      deps.backendStatus.update(res.backend)
      showToast(
        `Resolved conflict on ${conflict.shortId ?? conflict.recordId} (kept ${keep === "remote" || keep === "board" ? "remote" : "local"})`,
        "good",
      )
      void deps.refreshTasks(true)
    })
  }

  const openLiveRequestInDrawer = (req: LiveRequestItem, cockpits: SiblingCockpits): void => {
    deps.drawer.openCustom((badges, titleEl, bodyEl) => {
      renderLiveRequestDrawer(
        badges,
        titleEl,
        bodyEl,
        req,
        cockpits,
        (taskId) => void deps.drawer.open(taskId, false),
        (sid, hid) => openSession(sid, cockpits, hid),
        resumeSession,
        { onRequestClosed, onFocusSession: focusSession, onToast: showToast },
      )
    })
  }

  const openConflictInDrawer = (conflict: ParkedConflictSummary): void => {
    deps.drawer.openCustom((badges, titleEl, bodyEl) => {
      renderConflictDrawer(badges, titleEl, bodyEl, conflict, Date.now(), {
        onSelectTask: (taskId) => void deps.drawer.open(taskId, false),
        onResolved: (backend, keep) => {
          deps.backendStatus.update(backend)
          showToast(
            `Resolved conflict on ${conflict.shortId ?? conflict.recordId} (kept ${keep === "remote" || keep === "board" ? "remote" : "local"})`,
            "good",
          )
          if (deps.drawer.isOpen()) deps.drawer.close()
          void deps.refreshTasks(true)
        },
        onToast: showToast,
      })
    })
  }

  const openMemoryInDrawer = (
    mem: Parameters<typeof renderMemoryDrawer>[3],
    allMemories: Parameters<typeof renderMemoryDrawer>[4],
  ): void => {
    deps.drawer.openCustom((badges, titleEl, bodyEl) => {
      renderMemoryDrawer(badges, titleEl, bodyEl, mem, allMemories, (nextMem) => openMemoryInDrawer(nextMem, allMemories))
    })
  }

  const buildOverviewCallbacks = (cockpits: SiblingCockpits): OverviewCallbacks => ({
    onSelectTask: (id) => void deps.drawer.open(id),
    onLaunchTask: (task) => deps.launcher.openComposer(toQueuedTask(task), { replaceSelection: true }),
    onHandBackTask: (task) => deps.launcher.openComposer(toQueuedTask(task), { replaceSelection: true }),
    onSelectLiveRequest: (req) => openLiveRequestInDrawer(req, cockpits),
    onAcceptLiveRequest: quickAcceptLiveRequest,
    onDismissLiveRequest: dismissSingleLiveRequest,
    onDismissStaleRequests: dismissStaleBatch,
    onLoadSession: (sid, hid) => openSession(sid, cockpits, hid),
    onOpenLiveSession: openLiveSession,
    onFocusSession: focusSession,
    onResumeSession: resumeSession,
    onSelectIncident: (inc) => {
      deps.state.selectedIncidentId = inc.id
      deps.drawer.openCustom(
        (badges, titleEl, bodyEl) => {
          renderIncidentDrawer(badges, titleEl, bodyEl, inc, cockpits, (taskId) => void deps.drawer.open(taskId, false))
        },
        { preserve: "incident" },
      )
    },
    onResolveConflict: resolveConflictInline,
    onInspectConflict: openConflictInDrawer,
    onOpenLiveAttention: () => {
      deps.liveRequests.setSelectedSession("")
      deps.liveRequests.setFilterMode("attention")
      deps.setView("requests")
    },
    onOpenLiveWorkspace: () => {
      deps.liveRequests.setSelectedSession("")
      deps.liveRequests.setFilterMode("all")
      deps.setView("requests")
    },
    onOpenTasksFilter: deps.openTasksPreset,
    onSwitchView: (mode) => deps.setView(mode),
    onOpenBackend: () => deps.backendStatus.setOpen(true),
    onOpenQuotapus: deps.openQuotapus,
  })

  return {
    focusSession,
    resumeSession,
    openSession,
    openLiveSession,
    openLiveRequestInDrawer,
    openConflictInDrawer,
    openMemoryInDrawer,
    buildOverviewCallbacks,
  }
}
