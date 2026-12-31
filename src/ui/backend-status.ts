import { existsSync } from "node:fs"
import { configPath, loadConfig } from "../charter/config.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import { CouchDBStore } from "../store/couchdb.js"
import { MemoryStore } from "../store/memory.js"
import { outboxKey, type OfflineDb } from "../store/offline/outbox.js"
import { RemoteHttpStore } from "../store/remote.js"
import { SplitStore, unwrapCachedRemoteStore } from "../store/split-store.js"
import { SqliteStore } from "../store/sqlite/sqlite-store.js"
import type { Store, StoreHealth } from "../store/types.js"

export type BackendMode = "split" | "local" | "couchdb" | "remote" | "memory"
export type BackendOverallState = "healthy" | "attention" | "degraded" | "offline"
export type BackendLegState = "online" | "standby" | "attention" | "degraded" | "offline"

export interface BackendLegStatus {
  readonly id: "local" | "shared" | "primary" | "cache"
  readonly title: string
  readonly kind: string
  readonly state: BackendLegState
  readonly stateLabel: string
  readonly owns: readonly string[]
  readonly endpoint?: string
  readonly upstreamEndpoint?: string
  readonly detail?: string
  readonly roleSummary: string
}

export interface ParkedConflictSummary {
  readonly conflictId: string
  readonly db: OfflineDb
  readonly recordId: string
  readonly shortId?: string
  readonly title?: string
  readonly reason: string
  readonly at: string
  readonly session?: string
  readonly resolveCommand: string
  readonly keepCommand: string
}

export interface BackendOfflineDetails {
  readonly enabled: boolean
  readonly degraded: boolean
  readonly cacheDir: string
  readonly offlineSince?: string
  readonly snapshotAgeSeconds?: number
  readonly pendingWrites: number
  readonly parkedConflicts: number
  readonly conflicts?: readonly ParkedConflictSummary[]
}

export interface BackendConfigSummary {
  readonly source: "config-file" | "env-override" | "default"
  readonly configFile?: string
  readonly envOverrides: readonly string[]
  readonly configuredBackend: string
  readonly offlineCacheEnabled: boolean
  readonly timeoutMs?: number
}

export interface BackendTopologyStatus {
  readonly checkedAt: string
  readonly mode: BackendMode
  readonly state: BackendOverallState
  readonly badgeLabel: string
  readonly headline: string
  readonly summary: string
  readonly legs: readonly BackendLegStatus[]
  readonly offline?: BackendOfflineDetails
  readonly config: BackendConfigSummary
}

const ALL_RECORD_TYPES = ["Requests", "Approvals", "Commit ledger", "Tasks", "Incidents", "Memories"] as const
const LOCAL_SPLIT_RECORDS = ["Requests", "Approvals", "Commit ledger"] as const
const SHARED_SPLIT_RECORDS = ["Tasks", "Incidents", "Memories"] as const

const CONFIG_ENV_KEYS = [
  "RATTORNEY_STORE",
  "RATTORNEY_STORE_BACKEND",
  "RATTORNEY_REMOTE_URL",
  "RATTORNEY_COUCHDB_URL",
  "RATTORNEY_SQLITE_PATH",
  "RATTORNEY_OFFLINE_CACHE",
  "RATTORNEY_CACHE_DIR",
  "RATTORNEY_CONFIG_DIR",
] as const

/** Strip credentials, query strings, and fragments from URL endpoints while leaving file paths untouched. */
export function sanitizeEndpoint(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      parsed.username = ""
      parsed.password = ""
      parsed.search = ""
      parsed.hash = ""
      return parsed.toString().replace(/\/+$/, "")
    } catch {
      return undefined
    }
  }
  return trimmed
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`
}

function readConfigSummary(env: NodeJS.ProcessEnv, fallbackBackend: string): BackendConfigSummary {
  const envOverrides = CONFIG_ENV_KEYS.filter((key) => Boolean(env[key]?.trim()))
  const file = configPath(env)
  const hasFile = existsSync(file)
  let configuredBackend = fallbackBackend
  let offlineCacheEnabled = false
  let timeoutMs: number | undefined

  try {
    const cfg = loadConfig(env)
    configuredBackend = env.RATTORNEY_STORE === "memory" ? "memory" : cfg.store.backend
    offlineCacheEnabled = cfg.store.offline_cache === true
    timeoutMs = cfg.store.timeout_ms
  } catch {
    // Keep UI live even if config file cannot be parsed; health status reflects active store.
  }

  const source: BackendConfigSummary["source"] =
    envOverrides.length > 0 ? "env-override" : hasFile ? "config-file" : "default"

  return {
    source,
    ...(hasFile ? { configFile: file } : {}),
    envOverrides,
    configuredBackend,
    offlineCacheEnabled,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

function detectMode(store: Store, health: StoreHealth): BackendMode {
  if (store instanceof SplitStore || health.local) return "split"
  if (store instanceof SqliteStore || health.backend === "sqlite") return "local"
  if (store instanceof CouchDBStore || health.backend === "couchdb") return "couchdb"
  if (store instanceof RemoteHttpStore || unwrapCachedRemoteStore(store) || health.backend.startsWith("remote")) {
    return "remote"
  }
  if (store instanceof MemoryStore || health.backend === "memory") return "memory"
  return "local"
}

function buildCacheLeg(offline: BackendOfflineDetails): BackendLegStatus {
  let state: BackendLegState = "standby"
  let stateLabel = "Standby"
  if (offline.degraded) {
    state = "degraded"
    stateLabel = "Serving cache"
  } else if (offline.parkedConflicts > 0) {
    state = "attention"
    stateLabel = plural(offline.parkedConflicts, "conflict")
  } else if (offline.pendingWrites > 0) {
    state = "attention"
    stateLabel = `${offline.pendingWrites} queued`
  }

  return {
    id: "cache",
    title: "Offline Cache",
    kind: "offline-cache",
    state,
    stateLabel,
    owns: ["Snapshot reads", "Write outbox"],
    endpoint: sanitizeEndpoint(offline.cacheDir),
    roleSummary: offline.degraded
      ? "Remote server unreachable: serving cached work-item snapshots and queueing writes in the outbox until reconnect."
      : "Mirrors shared work-item snapshots locally and buffers writes if the remote server goes offline.",
  }
}

function readParkedConflicts(cachedStore: ReturnType<typeof unwrapCachedRemoteStore>): ParkedConflictSummary[] | undefined {
  if (!cachedStore) return undefined
  const parked = cachedStore.outbox
    .list()
    .filter((e) => e.state === "parked")
    .sort((a, b) => (b.conflict?.at ?? b.updatedAt).localeCompare(a.conflict?.at ?? a.updatedAt))
  if (parked.length === 0) return undefined
  return parked.slice(0, 50).map((e) => {
    const title =
      (typeof (e.latest as { title?: unknown })?.title === "string" ? (e.latest as { title: string }).title : undefined) ??
      (typeof (e.conflict?.boardValue as { title?: unknown })?.title === "string"
        ? (e.conflict!.boardValue as { title: string }).title
        : undefined)
    const shortId = e.db === "tasks" ? deriveShortTaskId(e.recordId) : undefined
    const conflictId = outboxKey(e.db, e.recordId)
    return {
      conflictId,
      db: e.db,
      recordId: e.recordId,
      ...(shortId ? { shortId } : {}),
      ...(title ? { title } : {}),
      reason: e.conflict?.reason ?? e.reason ?? "Write conflicted with remote revision",
      at: e.conflict?.at ?? e.updatedAt,
      ...(e.conflict?.session ? { session: e.conflict.session } : {}),
      resolveCommand: `rattorney conflict resolve --id ${conflictId} --keep remote`,
      keepCommand: `rattorney conflict resolve --id ${conflictId} --keep local`,
    }
  })
}

/**
 * Inspect the active `Store` instance and its live `health()` to produce a safe,
 * secret-free backend topology report explaining how backends are configured and collaborating.
 */
export async function inspectBackendTopology(
  store: Store,
  options: { readonly env?: NodeJS.ProcessEnv; readonly now?: () => number } = {},
): Promise<BackendTopologyStatus> {
  const env = options.env ?? process.env
  const checkedAt = new Date((options.now ?? (() => Date.now()))()).toISOString()

  let health: StoreHealth
  try {
    health = await store.health()
  } catch (err) {
    health = {
      ok: false,
      backend: store instanceof SplitStore ? "remote" : store instanceof CouchDBStore ? "couchdb" : "unknown",
      endpoint: store.endpoint,
      detail: err instanceof Error ? err.message : String(err),
    }
  }

  const mode = detectMode(store, health)
  const cachedStore = unwrapCachedRemoteStore(store)
  const offlineSince =
    (store instanceof SplitStore ? store.offlineSince : undefined) ?? cachedStore?.offlineSince
  const conflicts = health.offline?.enabled ? readParkedConflicts(cachedStore) : undefined
  const offline: BackendOfflineDetails | undefined = health.offline?.enabled
    ? {
        enabled: true,
        degraded: health.offline.degraded,
        cacheDir: health.offline.cacheDir,
        ...(offlineSince ? { offlineSince } : {}),
        ...(health.offline.snapshotAgeSeconds !== undefined
          ? { snapshotAgeSeconds: health.offline.snapshotAgeSeconds }
          : {}),
        pendingWrites: health.offline.pendingWrites,
        parkedConflicts: health.offline.parkedConflicts,
        ...(conflicts ? { conflicts } : {}),
      }
    : undefined

  const config = readConfigSummary(env, mode === "split" ? "remote" : mode)
  const storeEndpoint = sanitizeEndpoint(store.endpoint)
  const healthEndpoint = sanitizeEndpoint(health.endpoint)

  if (mode === "split") {
    const localOk = health.local ? health.local.ok : true
    const localLeg: BackendLegStatus = {
      id: "local",
      title: "Local SQLite",
      kind: health.local?.backend ?? "sqlite",
      state: localOk ? "online" : "offline",
      stateLabel: localOk ? "Online" : "Offline",
      owns: [...LOCAL_SPLIT_RECORDS],
      endpoint: sanitizeEndpoint(health.local?.endpoint),
      roleSummary:
        "Workstation-local WAL database keeping session contracts and git commit gates fast and offline-safe.",
    }

    const sharedState: BackendLegState = health.ok
      ? "online"
      : offline?.degraded
        ? "degraded"
        : "offline"
    const sharedLeg: BackendLegStatus = {
      id: "shared",
      title: "Remote Server",
      kind: health.backend,
      state: sharedState,
      stateLabel: health.ok ? "Online" : offline?.degraded ? "Unreachable (cached)" : "Offline",
      owns: [...SHARED_SPLIT_RECORDS],
      endpoint: storeEndpoint ?? healthEndpoint,
      ...(storeEndpoint && healthEndpoint && storeEndpoint !== healthEndpoint
        ? { upstreamEndpoint: healthEndpoint }
        : {}),
      ...(health.detail ? { detail: health.detail } : {}),
      roleSummary: "Shared HTTP service synchronizing tasks, incidents, and memories across machines.",
    }

    const legs: BackendLegStatus[] = [localLeg, sharedLeg]
    if (offline) legs.push(buildCacheLeg(offline))

    let state: BackendOverallState = "healthy"
    let badgeLabel = "Split · SQLite + Remote"
    if (!localOk || (!health.ok && !offline?.degraded)) {
      state = "offline"
      badgeLabel = !localOk ? "Split · Local error" : "Split · Remote offline"
    } else if (offline?.degraded) {
      state = "degraded"
      badgeLabel = "Split · Offline cache"
    } else if (offline && offline.parkedConflicts > 0) {
      state = "attention"
      badgeLabel = `Split · ${plural(offline.parkedConflicts, "conflict")}`
    } else if (offline && offline.pendingWrites > 0) {
      state = "attention"
      badgeLabel = `Split · ${offline.pendingWrites} queued`
    }

    const headline = offline
      ? "Split mode: Local SQLite + Remote Server + Offline Cache"
      : "Split mode: Local SQLite + Remote Server"
    const summary = offline?.degraded
      ? "Session contracts stay local in SQLite; the remote server is unreachable, so tasks are being served from the offline cache snapshot."
      : offline && offline.parkedConflicts > 0
        ? `Session contracts run locally in SQLite while shared work items sync with the remote server (${plural(offline.parkedConflicts, "parked conflict")} waiting in the offline cache).`
        : offline
          ? "Session contracts run locally in SQLite while tasks, incidents, and memories sync with the remote server (backed by an active offline cache)."
          : "Session contracts run locally in SQLite while tasks, incidents, and memories talk directly to the remote server."

    return { checkedAt, mode, state, badgeLabel, headline, summary, legs, ...(offline ? { offline } : {}), config }
  }

  if (mode === "remote") {
    const sharedState: BackendLegState = health.ok ? "online" : offline?.degraded ? "degraded" : "offline"
    const sharedLeg: BackendLegStatus = {
      id: "shared",
      title: "Remote Service",
      kind: health.backend,
      state: sharedState,
      stateLabel: health.ok ? "Online" : offline?.degraded ? "Unreachable (cached)" : "Offline",
      owns: [...ALL_RECORD_TYPES],
      endpoint: storeEndpoint ?? healthEndpoint,
      ...(storeEndpoint && healthEndpoint && storeEndpoint !== healthEndpoint
        ? { upstreamEndpoint: healthEndpoint }
        : {}),
      ...(health.detail ? { detail: health.detail } : {}),
      roleSummary: "Remote HTTP rattorney service storing all session and work records.",
    }
    const legs: BackendLegStatus[] = [sharedLeg]
    if (offline) legs.push(buildCacheLeg(offline))
    const state: BackendOverallState =
      !health.ok && !offline?.degraded ? "offline" : offline?.degraded ? "degraded" : offline && (offline.parkedConflicts > 0 || offline.pendingWrites > 0) ? "attention" : "healthy"
    const badgeLabel =
      state === "offline" ? "Remote · Offline" : state === "degraded" ? "Remote · Offline cache" : offline && offline.parkedConflicts > 0 ? `Remote · ${plural(offline.parkedConflicts, "conflict")}` : "Remote · Server"
    return {
      checkedAt,
      mode,
      state,
      badgeLabel,
      headline: offline ? "Remote service + Offline Cache" : "Remote HTTP service",
      summary: offline?.degraded ? "Remote service is unreachable; reads are served from the offline snapshot cache." : "Connected to the remote rattorney HTTP service.",
      legs,
      ...(offline ? { offline } : {}),
      config,
    }
  }

  const singleTitle = mode === "couchdb" ? "Direct CouchDB" : mode === "memory" ? "In-Memory Store" : "Local SQLite"
  const singleRole =
    mode === "couchdb"
      ? "Direct CouchDB transport holding all request contracts, approvals, tasks, incidents, and memories."
      : mode === "memory"
        ? "Ephemeral in-process store used for tests or scratch sessions (data is not persisted to disk)."
        : "Single embedded WAL SQLite database holding all session contracts, approvals, and tasks on this machine."
  const state: BackendOverallState = health.ok ? "healthy" : "offline"
  const badgeLabel =
    mode === "couchdb" ? (health.ok ? "CouchDB" : "CouchDB · Offline") : mode === "memory" ? "Memory" : health.ok ? "Local · SQLite" : "Local · Error"
  const primaryLeg: BackendLegStatus = {
    id: "primary",
    title: singleTitle,
    kind: health.backend,
    state: health.ok ? "online" : "offline",
    stateLabel: health.ok ? "Online" : "Offline",
    owns: [...ALL_RECORD_TYPES],
    endpoint: healthEndpoint ?? storeEndpoint,
    ...(health.detail ? { detail: health.detail } : {}),
    roleSummary: singleRole,
  }
  return { checkedAt, mode, state, badgeLabel, headline: `${singleTitle} (single backend)`, summary: singleRole, legs: [primaryLeg], config }
}
