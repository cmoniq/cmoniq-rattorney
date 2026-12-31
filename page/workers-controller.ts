import type { WorkerStatusView, WorkersOverviewResponse } from "./types.js"

/**
 * Best-effort fetcher for read-only `/api/workers` enrichment (`SRQ-RAT-230`).
 * Ignores out-of-order responses and swallows transport failures so core triage never blocks.
 */
export function createWorkersPoller(onUpdate: (workers: readonly WorkerStatusView[]) => void): {
  readonly getWorkers: () => readonly WorkerStatusView[]
  readonly refresh: (forceRefresh?: boolean) => Promise<void>
} {
  let workers: readonly WorkerStatusView[] = []
  let seq = 0
  return {
    getWorkers: () => workers,
    refresh: async (forceRefresh = false): Promise<void> => {
      const generation = ++seq
      try {
        const res = await fetch(forceRefresh ? "/api/workers?refresh=1" : "/api/workers", { cache: "no-store" })
        if (!res.ok || generation !== seq) return
        const payload = (await res.json()) as WorkersOverviewResponse
        if (generation !== seq || !Array.isArray(payload.workers)) return
        workers = payload.workers
        onUpdate(workers)
      } catch {
        // Workers status is best-effort enrichment; failures never block core task triage.
      }
    },
  }
}
