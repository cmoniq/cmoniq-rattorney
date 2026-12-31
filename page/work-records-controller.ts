import type { FilterState } from "./filters.js"
import type { PageElements } from "./page-elements.js"
import {
  renderIncidentsView,
  type IncidentFilterMode,
  type IncidentOverviewItem,
  type IncidentOverviewResponse,
} from "./render-incidents.js"
import {
  renderMemoriesView,
  type MemoriesViewState,
  type MemoryOverviewItem,
  type MemoryOverviewResponse,
} from "./render-memories.js"
import type { SiblingCockpits } from "./types.js"

export interface WorkRecordsController {
  renderIncidents(state: FilterState, cockpits: SiblingCockpits): void
  renderMemories(state: FilterState): void
  refreshActive(state: FilterState, cockpits: SiblingCockpits, force: boolean): void
  preloadIncidents(force?: boolean): Promise<void>
  getIncidents(): IncidentOverviewResponse | null
}

/** Lazy fetch + render controller for the read-only Incidents and Memories workspaces. */
export function createWorkRecordsController(
  dom: PageElements,
  callbacks: {
    readonly onSelectTask: (taskId: string) => void
    readonly onSelectIncident: (inc: IncidentOverviewItem, cockpits: SiblingCockpits) => void
    readonly onSelectMemory: (mem: MemoryOverviewItem, allMemories: readonly MemoryOverviewItem[]) => void
    readonly onStateChange?: () => void
    readonly onIncidentCounts?: (counts: IncidentOverviewResponse["counts"]) => void
  },
): WorkRecordsController {
  let incidentsData: IncidentOverviewResponse | null = null
  let incidentsLoading = false
  let incidentsError: string | null = null
  let incidentFilter: IncidentFilterMode = "active"

  let memoriesData: MemoryOverviewResponse | null = null
  let memoriesLoading = false
  let memoriesError: string | null = null
  const memState: MemoriesViewState = { tag: "", hideSuperseded: true, limit: 24, focusedId: "" }

  let lastState: FilterState | undefined
  let lastCockpits: SiblingCockpits = {}

  const drawIncidents = (): void => {
    if (!lastState || lastState.view !== "incidents") return
    const currentState = lastState
    renderIncidentsView(
      dom.incidentsView,
      incidentsData,
      incidentFilter,
      currentState.project,
      currentState.tag,
      currentState.query,
      currentState.groupBy,
      currentState.collapsedProjects,
      currentState.collapsedTags,
      lastCockpits,
      incidentsLoading,
      incidentsError,
      {
        onFilterChange: (mode) => {
          incidentFilter = mode
          drawIncidents()
        },
        onTagChange: (nextTag) => {
          currentState.tag = nextTag
          callbacks.onStateChange?.()
          drawIncidents()
        },
        onSelectIncident: (inc) => callbacks.onSelectIncident(inc, lastCockpits),
        onSelectTask: callbacks.onSelectTask,
        onRetry: () => void fetchIncidents(true),
      },
    )
  }

  const drawMemories = (): void => {
    if (!lastState || lastState.view !== "memories") return
    const currentState = lastState
    memState.tag = currentState.tag
    renderMemoriesView(
      dom.memoriesView,
      memoriesData,
      memState,
      currentState.query,
      currentState.groupBy,
      currentState.collapsedTags,
      memoriesLoading,
      memoriesError,
      {
        onChange: () => drawMemories(),
        onTagChange: (nextTag) => {
          currentState.tag = nextTag
          callbacks.onStateChange?.()
        },
        onSelectMemory: (mem, allMemories) => {
          memState.focusedId = mem.id
          callbacks.onSelectMemory(mem, allMemories)
        },
        onRetry: () => void fetchMemories(true),
      },
    )
  }

  const fetchIncidents = async (force = false): Promise<void> => {
    if (incidentsLoading) return
    if (!force && incidentsData && !incidentsError) return
    incidentsLoading = true
    if (force) incidentsData = null
    incidentsError = null
    drawIncidents()
    try {
      const res = await fetch(force ? "/api/incidents?refresh=1" : "/api/incidents", { cache: "no-store" })
      const payload = (await res.json()) as IncidentOverviewResponse & { detail?: string }
      if (!res.ok) throw new Error(payload.detail || `HTTP ${res.status}`)
      incidentsData = payload
      callbacks.onIncidentCounts?.(payload.counts)
    } catch (err) {
      incidentsError = err instanceof Error ? err.message : String(err)
    } finally {
      incidentsLoading = false
      drawIncidents()
    }
  }

  const fetchMemories = async (force = false): Promise<void> => {
    if (memoriesLoading) return
    if (!force && memoriesData && !memoriesError) return
    memoriesLoading = true
    if (force) memoriesData = null
    memoriesError = null
    drawMemories()
    try {
      const res = await fetch(force ? "/api/memories?refresh=1" : "/api/memories", { cache: "no-store" })
      const payload = (await res.json()) as MemoryOverviewResponse & { detail?: string }
      if (!res.ok) throw new Error(payload.detail || `HTTP ${res.status}`)
      memoriesData = payload
    } catch (err) {
      memoriesError = err instanceof Error ? err.message : String(err)
    } finally {
      memoriesLoading = false
      drawMemories()
    }
  }

  return {
    renderIncidents(state, cockpits) {
      lastState = state
      lastCockpits = cockpits
      drawIncidents()
      if (!incidentsData && !incidentsError) void fetchIncidents(false)
    },
    renderMemories(state) {
      lastState = state
      drawMemories()
      if (!memoriesData && !memoriesError) void fetchMemories(false)
    },
    refreshActive(state, cockpits, force) {
      lastState = state
      lastCockpits = cockpits
      if (state.view === "incidents") void fetchIncidents(force)
      else if (state.view === "memories") void fetchMemories(force)
    },
    async preloadIncidents(force = false) {
      await fetchIncidents(force)
    },
    getIncidents() {
      return incidentsData
    },
  }
}
