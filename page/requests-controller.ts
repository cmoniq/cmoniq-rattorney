import type { FilterState } from "./filters.js"
import type { PageElements } from "./page-elements.js"
import {
  renderLiveRequestsView,
  type LiveRequestFilterMode,
  type LiveRequestItem,
  type LiveRequestsCounts,
  type LiveRequestsResponse,
  type LiveStreamStatus,
} from "./render-requests.js"
import type { LaunchDispatcherInfo, SiblingCockpits, TaskOverviewItem, WorkerStatusView } from "./types.js"

const FALLBACK_POLL_MS = 5_000

export interface LiveRequestsController {
  render(
    state: FilterState,
    cockpits: SiblingCockpits,
    tasks?: readonly TaskOverviewItem[],
    dispatcher?: LaunchDispatcherInfo,
    workers?: readonly WorkerStatusView[],
  ): void
  refresh(force?: boolean): Promise<void>
  setLiveEnabled(enabled: boolean): void
  setFilterMode(mode: LiveRequestFilterMode): void
  setSelectedSession(sessionId: string): void
  getCounts(): LiveRequestsCounts | undefined
  getData(): LiveRequestsResponse | null
}

/** Manages live SSE subscription (with graceful polling fallback) and rendering for UC-1 Live Requests. */
export function createLiveRequestsController(
  dom: PageElements,
  callbacks: {
    readonly onSelectRequest: (req: LiveRequestItem, cockpits: SiblingCockpits) => void
    readonly onLoadSession: (sessionId: string, cockpits: SiblingCockpits, highlightRequestId?: string) => void
    readonly onFocusSession?: (sessionId: string, ide?: string) => void
    readonly onResumeSession?: (sessionId: string, ide?: string) => void
    readonly onSelectTask: (taskId: string) => void
    readonly onCountsChange: (counts: LiveRequestsCounts) => void
  },
): LiveRequestsController {
  let data: LiveRequestsResponse | null = null
  let loading = false
  let error: string | null = null
  let filterMode: LiveRequestFilterMode = "all"
  let selectedSession = ""
  let streamStatus: LiveStreamStatus = "connecting"
  let liveEnabled = true
  let eventSource: EventSource | null = null
  let fallbackTimer: number | undefined

  let lastState: FilterState | undefined
  let lastCockpits: SiblingCockpits = {}
  let lastTasks: readonly TaskOverviewItem[] = []
  let lastDispatcher: LaunchDispatcherInfo | undefined
  let lastWorkers: readonly WorkerStatusView[] = []

  const draw = (): void => {
    if (!lastState || lastState.view !== "requests") return
    renderLiveRequestsView(
      dom.requestsView,
      data,
      filterMode,
      selectedSession,
      lastState.query,
      streamStatus,
      lastCockpits,
      loading && !data,
      error,
      {
        onFilterChange: (mode) => {
          filterMode = mode
          draw()
        },
        onSessionChange: (ses) => {
          selectedSession = ses
          draw()
        },
        onSelectRequest: (req) => callbacks.onSelectRequest(req, lastCockpits),
        onLoadSession: (sessionId, highlightRequestId) =>
          callbacks.onLoadSession(sessionId, lastCockpits, highlightRequestId),
        ...(callbacks.onFocusSession ? { onFocusSession: callbacks.onFocusSession } : {}),
        ...(callbacks.onResumeSession ? { onResumeSession: callbacks.onResumeSession } : {}),
        onSelectTask: callbacks.onSelectTask,
        onRetry: () => void fetchSnapshot(true),
      },
      Date.now(),
      lastTasks,
      lastDispatcher,
      lastWorkers,
    )
  }

  const applyPayload = (payload: LiveRequestsResponse): void => {
    data = payload
    error = null
    loading = false
    callbacks.onCountsChange(payload.counts)
    draw()
  }

  const fetchSnapshot = async (force = false): Promise<void> => {
    if (loading && !force) return
    loading = true
    if (force) data = null
    if (!data) draw()
    try {
      const res = await fetch("/api/requests", { cache: "no-store" })
      const payload = (await res.json()) as LiveRequestsResponse & { detail?: string }
      if (!res.ok) throw new Error(payload.detail || `HTTP ${res.status}`)
      applyPayload(payload)
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
      loading = false
      draw()
    }
  }

  const stopPolling = (): void => {
    if (fallbackTimer !== undefined) {
      window.clearInterval(fallbackTimer)
      fallbackTimer = undefined
    }
  }

  const startPolling = (): void => {
    stopPolling()
    if (!liveEnabled) return
    streamStatus = "polling"
    draw()
    fallbackTimer = window.setInterval(() => {
      if (liveEnabled && !document.hidden) void fetchSnapshot(false)
    }, FALLBACK_POLL_MS)
  }

  const closeStream = (): void => {
    if (eventSource) {
      eventSource.close()
      eventSource = null
    }
  }

  const connectStream = (): void => {
    closeStream()
    stopPolling()
    if (!liveEnabled) {
      streamStatus = "paused"
      draw()
      return
    }
    if (typeof EventSource === "undefined") {
      startPolling()
      void fetchSnapshot(false)
      return
    }
    streamStatus = "connecting"
    draw()
    const es = new EventSource("/api/requests/stream")
    eventSource = es

    es.addEventListener("open", () => {
      streamStatus = "live"
      error = null
      draw()
    })

    es.addEventListener("requests", (event) => {
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as LiveRequestsResponse
        streamStatus = "live"
        applyPayload(payload)
      } catch {
        // Ignore malformed frame and wait for next snapshot.
      }
    })

    es.addEventListener("error", () => {
      if (!liveEnabled) return
      if (es.readyState === EventSource.CLOSED) {
        closeStream()
        startPolling()
      } else {
        streamStatus = "error"
        draw()
      }
    })
  }

  // Start immediately so the topbar Live badge stays current from any workspace.
  connectStream()
  void fetchSnapshot(false)

  return {
    render(state, cockpits, tasks, dispatcher, workers) {
      lastState = state
      lastCockpits = cockpits
      if (tasks !== undefined) lastTasks = tasks
      lastDispatcher = dispatcher
      if (workers !== undefined) lastWorkers = workers
      draw()
      if (!data && !loading) void fetchSnapshot(false)
    },
    async refresh(force = true) {
      await fetchSnapshot(force)
    },
    setLiveEnabled(enabled) {
      liveEnabled = enabled
      if (enabled) {
        connectStream()
        void fetchSnapshot(false)
      } else {
        closeStream()
        stopPolling()
        streamStatus = "paused"
        draw()
      }
    },
    setFilterMode(mode) {
      filterMode = mode
      draw()
    },
    setSelectedSession(sessionId) {
      selectedSession = sessionId
      draw()
    },
    getCounts() {
      return data?.counts
    },
    getData() {
      return data
    },
  }
}
