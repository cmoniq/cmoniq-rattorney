import type { Store } from "../store/types.js"
import {
  fetchRizzstructionsWithTimeout,
  isRizzstructionsPublicationSilent,
  rizzstructionsServiceUrl,
} from "./task-focus-publish.js"
import {
  buildDeferredWakeupsSnapshot,
  DEFERRED_WAKEUPS_NAMESPACE,
  WAKE_UP_ALLOWED_STATUSES,
  type DeferredWakeupsSnapshot,
} from "./task-wakeup.js"

/**
 * Best-effort publisher of machine-wide `deferred-wakeups` state to rizzstructions (`SRQ-RAT-197`).
 *
 * Lives in `core/` beside `task-focus-publish.ts` so `WorkEngine` publishes automatically after
 * any CLI, MCP, HTTP, OpenCode, or direct API task mutation touching a wake-up trigger, without
 * depending on `adapters/`. Strictly fail-open when rizzstructions is absent or unreachable.
 */

const DEFAULT_TIMEOUT_MS = 1000

/** Minimum interval between opportunistic contract-publisher hydration checks per service URL. */
const WAKEUP_HYDRATE_INTERVAL_MS = 60_000

const lastHydratedAtByUrl = new Map<string, number>()

/** Reset the in-process hydration throttle (for unit tests). */
export function resetWakeupHydrationCache(): void {
  lastHydratedAtByUrl.clear()
}

async function listWaitingSnapshot(store: Store, now?: Date): Promise<DeferredWakeupsSnapshot | undefined> {
  if (typeof store.listTasks !== "function") return undefined
  const docs = await store.listTasks({ statuses: WAKE_UP_ALLOWED_STATUSES })
  const publishedAt = (now ?? new Date()).toISOString()
  return buildDeferredWakeupsSnapshot(
    docs.map((doc) => doc.value),
    publishedAt,
  )
}

/**
 * Publish the current machine-wide `deferred-wakeups` snapshot from `store` to rizzstructions.
 *
 * Always posts even when `tasks` is empty so clearing, promoting, or closing the last waiting
 * wake-up task immediately clears rizzstructions' cached machine state.
 */
export async function publishDeferredWakeups(
  store: Store,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  now?: Date,
): Promise<boolean> {
  if (isRizzstructionsPublicationSilent(env)) return false
  const url = rizzstructionsServiceUrl(env)
  if (!url) return false
  try {
    const snapshot = await listWaitingSnapshot(store, now)
    if (!snapshot) return false
    const response = await fetchRizzstructionsWithTimeout(`${url}/state`, timeoutMs, {
      program: "rattorney",
      scope: "machine",
      namespace: DEFERRED_WAKEUPS_NAMESPACE,
      value: snapshot,
    })
    if (response?.ok) {
      lastHydratedAtByUrl.set(url, Date.now())
      return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * Opportunistically hydrate `deferred-wakeups` when `contract-publisher` posts session state,
 * so a freshly restarted rizzstructions service discovers existing waiting wake-up tasks.
 *
 * Stays completely silent (zero HTTP calls) when no waiting task in `store` carries a `wakeUp`.
 */
export async function maybeHydrateDeferredWakeups(
  store: Store,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<boolean> {
  if (isRizzstructionsPublicationSilent(env)) return false
  const url = rizzstructionsServiceUrl(env)
  if (!url) return false
  const nowMs = Date.now()
  const prev = lastHydratedAtByUrl.get(url)
  if (prev !== undefined && nowMs - prev < WAKEUP_HYDRATE_INTERVAL_MS) return false
  try {
    const snapshot = await listWaitingSnapshot(store)
    if (!snapshot || snapshot.tasks.length === 0) return false
    const response = await fetchRizzstructionsWithTimeout(`${url}/state`, timeoutMs, {
      program: "rattorney",
      scope: "machine",
      namespace: DEFERRED_WAKEUPS_NAMESPACE,
      value: snapshot,
    })
    if (response?.ok) {
      lastHydratedAtByUrl.set(url, nowMs)
      return true
    }
    return false
  } catch {
    return false
  }
}
