import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ShortTaskIdError } from "../core/task-short-id.js"
import type { Store } from "../store/types.js"
import { inspectBackendTopology, type BackendTopologyStatus } from "./backend-status.js"
import {
  createRattorneyCockpitDiscovery,
  resolveSiblingCockpits,
  type SiblingCockpits,
} from "./cockpit-links.js"
import { createGenMemo, formatHostUrl, loadAssetIndex, MIME_BY_EXTENSION, SECURITY_HEADERS, sendBytes, sendJson, sendStoreUnavailable } from "./http-helpers.js"
import { inspectLauncher, type IdeLauncherOptions } from "./ide-launcher.js"
import { injectCsrfMeta } from "./launch-guard.js"
import { createLaunchOptionsInspector, type LaunchOptionsInspectorDeps } from "./launch-quotapus.js"
import { handleLaunchRoute } from "./launch-routes.js"
import { parseAnalyticsFilter, parseOverviewFilter } from "./query-filters.js"
import { createRequestsRouteController, makeTagMapReaders } from "./requests-routes.js"
import { buildTaskAnalytics, type TaskAnalyticsResponse } from "./task-analytics.js"
import { createUiTaskCache } from "./task-cache.js"
import { buildTaskDetail, buildTaskOverview, type TaskOverviewResponse } from "./task-overview-model.js"
import { buildIncidentOverview, buildMemoryOverview, createWorkRecordsReader } from "./work-records-model.js"

/** Default loopback host for rattorney's read-only task overview UI. */
export const DEFAULT_UI_HOST = "127.0.0.1"

/** Default loopback port for rattorney's read-only task overview UI. */
export const DEFAULT_UI_PORT = 4175

const ALLOWED_METHODS = "GET, HEAD"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
const MAX_DIST_SEARCH_LEVELS = 5
const BACKEND_STATUS_TTL_MS = 10_000

/** Whether a bind address is strictly loopback-only. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

/** Locate the built `dist/page` directory relative to this module (works across `dist/src` and `dist/build-*`). */
export function resolveUiPageDir(override?: string): string {
  if (override) return override
  let cursor = dirname(fileURLToPath(import.meta.url))
  for (let level = 0; level <= MAX_DIST_SEARCH_LEVELS; level += 1) {
    const candidate = join(cursor, "page")
    if (existsSync(join(candidate, "index.html"))) return candidate
    const distCandidate = join(cursor, "dist", "page")
    if (existsSync(join(distCandidate, "index.html"))) return distCandidate
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "page")
}

export interface RattorneyUiServerOptions {
  /** Store backing read-only task queries (SQLite, remote, CouchDB, or MemoryStore in tests). */
  readonly store: Store
  /** Loopback bind address (default `127.0.0.1`). Non-loopback addresses are refused. */
  readonly host?: string
  /** Loopback port (default `4175`; `0` asks the OS for an ephemeral free port). */
  readonly port?: number
  /** Optional override for built static page directory (`dist/page`). */
  readonly pageDir?: string
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number
  /** Optional sibling cockpit URL overrides (falls back to `cmoniq-tools.json`). */
  readonly cockpits?: SiblingCockpits
  /** Optional process environment for discovering `cmoniq-tools.json` and IDE binaries. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional IDE session launcher overrides (used by CLI or deterministic tests). */
  readonly launcher?: IdeLauncherOptions
  /** Optional quotapus & model discovery overrides (used by deterministic tests). */
  readonly launchOptions?: Omit<LaunchOptionsInspectorDeps, "env" | "now" | "launcherOptions">
  /** Optional override to force-enable or disable in-process delta task caching (for tests). */
  readonly cacheTasks?: boolean
  /** Optional custom fetch used when probing sibling cockpit health on `GET /api/cockpits`. */
  readonly probeFetch?: typeof fetch
}

export interface RattorneyUiServer {
  readonly host: string
  readonly port: number
  readonly url: string
  readonly csrfToken: string
  readonly closed: Promise<void>
  close(): Promise<void>
}

/**
 * Start rattorney's loopback-only task overview Web UI server.
 * Rejects every non-GET/HEAD method with HTTP 405 + `Allow: GET, HEAD` without mutating the store.
 */
export async function startRattorneyUiServer(options: RattorneyUiServerOptions): Promise<RattorneyUiServer> {
  const host = (options.host ?? DEFAULT_UI_HOST).trim()
  if (!isLoopbackHost(host)) {
    throw new Error(
      `REFUSED: rattorney ui binds loopback addresses only (127.0.0.1, ::1, localhost), not "${host}".`,
    )
  }
  const port = options.port ?? DEFAULT_UI_PORT
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`REFUSED: rattorney ui port must be an integer between 0 and 65535 (got "${String(port)}").`)
  }
  const pageDir = resolveUiPageDir(options.pageDir)
  const now = options.now ?? (() => Date.now())
  const csrfToken = randomBytes(24).toString("hex")
  const launcherOptions: IdeLauncherOptions = {
    ...(options.env ? { env: options.env } : {}),
    ...options.launcher,
  }
  const readCockpits = () => resolveSiblingCockpits(options.cockpits, options.env)
  const cockpitDiscovery = createRattorneyCockpitDiscovery(options.cockpits, options.env, options.probeFetch)
  const readLauncherInfo = () => inspectLauncher(launcherOptions)
  const launchOptionsInspector = createLaunchOptionsInspector({
    ...(options.env ? { env: options.env } : {}),
    now,
    launcherOptions,
    ...options.launchOptions,
  })
  const taskCache = createUiTaskCache({
    store: options.store,
    now,
    ...(options.cacheTasks !== undefined ? { enabled: options.cacheTasks } : {}),
  })
  taskCache.warmUp()
  const workRecords = createWorkRecordsReader(options.store, taskCache.enabled, now)

  let cachedBackend: { status: BackendTopologyStatus; checkedAtMs: number } | undefined
  const readBackendStatus = async (force = false): Promise<BackendTopologyStatus> => {
    if (!force && taskCache.enabled && cachedBackend && now() - cachedBackend.checkedAtMs < BACKEND_STATUS_TTL_MS) {
      return cachedBackend.status
    }
    const status = await inspectBackendTopology(options.store, { env: options.env, now })
    cachedBackend = { status, checkedAtMs: now() }
    return status
  }

  const overviewMemo = createGenMemo<TaskOverviewResponse>()
  const analyticsMemo = createGenMemo<TaskAnalyticsResponse>()
  const requestsRoutes = createRequestsRouteController(
    options.store,
    now,
    makeTagMapReaders(
      async () => (await taskCache.getSnapshot()).tasks,
      () => workRecords.listIncidents(),
    ),
  )

  let boundPort = port
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase()
    const parsedUrl = new URL(req.url ?? "/", `http://${DEFAULT_UI_HOST}`)
    const pathname = parsedUrl.pathname

    if (
      await handleLaunchRoute(req, res, pathname, parsedUrl, {
        getBoundPort: () => boundPort,
        csrfToken,
        launcherOptions,
        getTaskForLaunch: (id) => taskCache.getTaskForLaunch(id),
        getAllTasksForLaunch: async () => (await taskCache.getSnapshot()).tasks,
        getSessionMessages: (sessionId) => options.store.listMessagesBySession(sessionId),
        now,
        inspectLaunchOptions: (forceRefresh) => launchOptionsInspector.inspect(forceRefresh),
      })
    ) {
      return
    }

    const headOnly = method === "HEAD"
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed", allow: ["GET", "HEAD"] }, false, {
        Allow: ALLOWED_METHODS,
      })
      return
    }

    if (pathname === "/healthz") {
      sendJson(res, 200, { ok: true, service: "rattorney", readOnly: true }, headOnly)
      return
    }

    if (pathname === "/api/cockpits") {
      const forceRefresh = parsedUrl.searchParams.get("refresh") === "1"
      const live = await cockpitDiscovery.discover(forceRefresh)
      sendJson(
        res,
        200,
        { available: live.available, checkedAt: live.checkedAt, cockpits: readCockpits() },
        headOnly,
        {},
        req.headers["accept-encoding"],
      )
      return
    }

    if (pathname === "/api/backend") {
      const backend = await readBackendStatus(true)
      sendJson(res, 200, { readOnly: true, backend }, headOnly, {}, req.headers["accept-encoding"])
      return
    }

    if (pathname === "/api/incidents") {
      try {
        const items = await workRecords.listIncidents(parsedUrl.searchParams.get("refresh") === "1")
        sendJson(res, 200, buildIncidentOverview(items, now()), headOnly, {}, req.headers["accept-encoding"])
      } catch (err) {
        sendStoreUnavailable(res, err, headOnly)
      }
      return
    }

    if (pathname === "/api/memories") {
      try {
        const items = await workRecords.listMemories(parsedUrl.searchParams.get("refresh") === "1")
        sendJson(res, 200, buildMemoryOverview(items, now()), headOnly, {}, req.headers["accept-encoding"])
      } catch (err) {
        sendStoreUnavailable(res, err, headOnly)
      }
      return
    }

    if (await requestsRoutes.handle(req, res, pathname, headOnly)) {
      return
    }

    if (pathname === "/api/analytics") {
      const parsedFilter = parseAnalyticsFilter(parsedUrl.searchParams)
      if (!parsedFilter.ok) {
        sendJson(res, 400, { error: "invalid_query", detail: parsedFilter.detail }, headOnly)
        return
      }
      const forceRefresh = parsedUrl.searchParams.get("refresh") === "1"
      try {
        const snapshot = await taskCache.getSnapshot({ forceRefresh })
        const payload = analyticsMemo.getOrCompute(
          taskCache.enabled,
          snapshot.generation,
          JSON.stringify(parsedFilter.filter),
          () => buildTaskAnalytics(snapshot.tasks, parsedFilter.filter, now()),
        )
        sendJson(res, 200, payload, headOnly, {}, req.headers["accept-encoding"])
      } catch (err) {
        sendStoreUnavailable(res, err, headOnly)
      }
      return
    }

    if (pathname === "/api/tasks") {
      const parsedFilter = parseOverviewFilter(parsedUrl.searchParams)
      if (!parsedFilter.ok) {
        sendJson(res, 400, { error: "invalid_query", detail: parsedFilter.detail }, headOnly)
        return
      }
      const forceRefresh = parsedUrl.searchParams.get("refresh") === "1"
      try {
        const [snapshot, backend] = await Promise.all([
          taskCache.getSnapshot({ forceRefresh }),
          readBackendStatus(forceRefresh),
        ])
        const payload = overviewMemo.getOrCompute(
          taskCache.enabled,
          snapshot.generation,
          JSON.stringify(parsedFilter.filter),
          () => buildTaskOverview(snapshot.tasks, parsedFilter.filter, now()),
        )
        sendJson(
          res,
          200,
          { ...payload, cockpits: readCockpits(), launcher: readLauncherInfo(), backend },
          headOnly,
          {},
          req.headers["accept-encoding"],
        )
      } catch (err) {
        sendStoreUnavailable(res, err, headOnly)
      }
      return
    }

    if (pathname.startsWith("/api/tasks/")) {
      const rawSegment = pathname.slice("/api/tasks/".length)
      if (!rawSegment || rawSegment.includes("/")) {
        sendJson(res, 404, { error: "not_found" }, headOnly)
        return
      }
      let taskKey: string
      try {
        taskKey = decodeURIComponent(rawSegment)
      } catch {
        sendJson(res, 400, { error: "invalid_task_id", detail: "Task identifier is not valid URI encoding." }, headOnly)
        return
      }
      try {
        const ctx = await taskCache.getTaskWithContext(taskKey)
        if (!ctx) {
          sendJson(res, 404, { error: "task_not_found", detail: `No task found for "${taskKey}".` }, headOnly)
          return
        }
        sendJson(
          res,
          200,
          { ...buildTaskDetail(ctx.task, ctx.allTasks, now()), cockpits: readCockpits(), launcher: readLauncherInfo() },
          headOnly,
          {},
          req.headers["accept-encoding"],
        )
      } catch (err) {
        if (err instanceof ShortTaskIdError) {
          const ambiguous = /names \d+ tasks/.test(err.message)
          sendJson(
            res,
            ambiguous ? 409 : 404,
            { error: ambiguous ? "ambiguous_task_id" : "task_not_found", detail: err.message },
            headOnly,
          )
          return
        }
        sendStoreUnavailable(res, err, headOnly)
      }
      return
    }

    const assetName = pathname === "/" ? "index.html" : pathname === "/favicon.ico" ? "icon.svg" : pathname.slice(1)
    if (!assetName || assetName.includes("/") || assetName.includes("\\") || assetName.startsWith(".")) {
      sendJson(res, 404, { error: "not_found" }, headOnly)
      return
    }
    const assets = loadAssetIndex(pageDir)
    if (!assets.has(assetName)) {
      if (pathname === "/favicon.ico") {
        res.writeHead(204, SECURITY_HEADERS)
        res.end()
        return
      }
      sendJson(res, 404, { error: "not_found" }, headOnly)
      return
    }
    const contentType = MIME_BY_EXTENSION[extname(assetName).toLowerCase()] ?? "application/octet-stream"
    const rawAsset = readFileSync(join(pageDir, assetName))
    const body = assetName === "index.html" ? injectCsrfMeta(rawAsset.toString("utf8"), csrfToken) : rawAsset
    sendBytes(res, 200, contentType, body, headOnly)
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error", detail: err instanceof Error ? err.message : String(err) }, false)
      } else {
        res.end()
      }
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => rejectListen(err)
    server.once("error", onError)
    server.listen(port, host, () => {
      server.off("error", onError)
      resolveListen()
    })
  })

  const address = server.address()
  boundPort = typeof address === "object" && address !== null ? address.port : port
  let closing: Promise<void> | undefined

  const close = (): Promise<void> => {
    taskCache.stop()
    requestsRoutes.closeAll()
    if (!closing) {
      closing = new Promise<void>((resolveClose, rejectClose) => {
        server.closeIdleConnections?.()
        server.close((err) => {
          resolveClosed()
          if (err) rejectClose(err)
          else resolveClose()
        })
      })
    }
    return closing
  }

  return {
    host,
    port: boundPort,
    url: formatHostUrl(host, boundPort),
    csrfToken,
    closed,
    close,
  }
}
