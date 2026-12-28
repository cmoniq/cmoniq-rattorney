import type { FilterState } from "./filters.js"
import { analyticsQueryString, type PageElements } from "./page-elements.js"
import { renderAnalyticsView } from "./render-analytics.js"
import type { SiblingCockpits, TaskAnalyticsResponse } from "./types.js"

export interface AnalyticsController {
  render(state: FilterState, cockpits: SiblingCockpits): void
  fetch(state: FilterState, cockpits: SiblingCockpits, force?: boolean): Promise<void>
}

/** Lazy fetch + render controller for the Delivery -> Analytics view. */
export function createAnalyticsController(
  dom: PageElements,
  callbacks: {
    readonly onChangeWindow: (win: FilterState["analyticsDays"]) => void
    readonly onSelectTask: (taskId: string) => void
  },
): AnalyticsController {
  let lastAnalytics: TaskAnalyticsResponse | null = null
  let lastAnalyticsQuery = ""
  let loading = false
  let error: string | null = null
  let reqSeq = 0

  const render = (state: FilterState, cockpits: SiblingCockpits): void => {
    renderAnalyticsView(
      dom.changesView,
      lastAnalytics,
      state.analyticsDays,
      state.query,
      cockpits,
      loading,
      error,
      {
        onChangeWindow: callbacks.onChangeWindow,
        onSelectTask: callbacks.onSelectTask,
      },
    )
  }

  const fetchAnalytics = async (
    state: FilterState,
    cockpits: SiblingCockpits,
    force = false,
  ): Promise<void> => {
    const qs = analyticsQueryString(state)
    if (!force && qs === lastAnalyticsQuery && lastAnalytics && !error) return
    lastAnalyticsQuery = qs
    lastAnalytics = null
    loading = true
    error = null
    if (state.view === "changes") render(state, cockpits)

    const seq = ++reqSeq
    try {
      const res = await fetch(`/api/analytics?${qs}`, { cache: "no-store" })
      if (seq !== reqSeq) return
      const payload = (await res.json()) as TaskAnalyticsResponse & { detail?: string; recovery?: string }
      if (!res.ok) {
        throw new Error([payload.detail || `HTTP ${res.status}`, payload.recovery].filter(Boolean).join(" — "))
      }
      lastAnalytics = payload
      error = null
    } catch (err) {
      if (seq !== reqSeq) return
      error = err instanceof Error ? err.message : String(err)
    } finally {
      if (seq === reqSeq) {
        loading = false
        if (state.view === "changes") render(state, cockpits)
      }
    }
  }

  return { render, fetch: fetchAnalytics }
}
