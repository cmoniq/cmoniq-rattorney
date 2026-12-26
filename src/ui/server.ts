import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveTaskId, ShortTaskIdError } from "../core/task-short-id.js"
import { ALL_TASK_STATUSES, type TaskStatus } from "../core/work-model.js"
import type { Store } from "../store/types.js"
import { buildTaskAnalytics, type TaskAnalyticsFilter } from "./task-analytics.js"
import { buildTaskDetail, buildTaskOverview, type TaskOverviewFilter } from "./task-overview-model.js"

/** Default loopback host for rattorney's read-only task overview UI. */
export const DEFAULT_UI_HOST = "127.0.0.1"

/** Default loopback port for rattorney's read-only task overview UI. */
export const DEFAULT_UI_PORT = 4175

const ALLOWED_METHODS = "GET, HEAD"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
const MAX_DIST_SEARCH_LEVELS = 5

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
}

const VALID_STATUSES = new Set<string>(ALL_TASK_STATUSES)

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
}

export interface RattorneyUiServer {
  readonly host: string
  readonly port: number
  readonly url: string
  readonly closed: Promise<void>
  close(): Promise<void>
}

function sendBytes(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: Buffer | string,
  headOnly: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    ...SECURITY_HEADERS,
    ...extraHeaders,
  })
  res.end(headOnly ? "" : body)
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headOnly: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  sendBytes(res, status, "application/json; charset=utf-8", JSON.stringify(payload), headOnly, extraHeaders)
}

function sendStoreUnavailable(res: ServerResponse, err: unknown, headOnly: boolean): void {
  sendJson(
    res,
    503,
    {
      error: "store_unavailable",
      detail: err instanceof Error ? err.message : String(err),
      recovery: "Verify rattorney store health (`rattorney store health`) and retry.",
    },
    headOnly,
  )
}

function parseBoolParam(raw: string | null): boolean {
  if (!raw) return false
  const lower = raw.trim().toLowerCase()
  return lower === "1" || lower === "true" || lower === "yes"
}

function parseOverviewFilter(params: URLSearchParams): { ok: true; filter: TaskOverviewFilter } | { ok: false; detail: string } {
  const rawStatuses = params.get("status")?.trim()
  let statuses: TaskStatus[] | undefined
  if (rawStatuses) {
    const parsed: TaskStatus[] = []
    for (const part of rawStatuses.split(",")) {
      const value = part.trim()
      if (!value) continue
      if (!VALID_STATUSES.has(value)) {
        return { ok: false, detail: `Unknown task status "${value}". Valid statuses: ${ALL_TASK_STATUSES.join(", ")}.` }
      }
      parsed.push(value as TaskStatus)
    }
    if (parsed.length > 0) statuses = parsed
  }

  const project = params.get("project")?.trim() || undefined
  const chain = params.get("chain")?.trim() || undefined
  const model = params.get("model")?.trim() || undefined
  const query = params.get("q")?.trim() || undefined
  const activeOnly = parseBoolParam(params.get("active"))
  const readyOnly = parseBoolParam(params.get("ready"))
  const batchOnly = parseBoolParam(params.get("batch"))
  const includeAuditPlans =
    parseBoolParam(params.get("includeAuditPlans")) || parseBoolParam(params.get("all"))

  return {
    ok: true,
    filter: {
      ...(project ? { project } : {}),
      ...(statuses ? { statuses } : {}),
      ...(chain ? { chain } : {}),
      ...(model ? { model } : {}),
      ...(query ? { query } : {}),
      ...(activeOnly ? { activeOnly: true } : {}),
      ...(readyOnly ? { readyOnly: true } : {}),
      ...(batchOnly ? { batchOnly: true } : {}),
      ...(includeAuditPlans ? { includeAuditPlans: true } : {}),
    },
  }
}

function parseAnalyticsFilter(
  params: URLSearchParams,
): { ok: true; filter: TaskAnalyticsFilter } | { ok: false; detail: string } {
  const project = params.get("project")?.trim() || undefined
  const chain = params.get("chain")?.trim() || undefined
  const includeAuditPlans =
    parseBoolParam(params.get("includeAuditPlans")) || parseBoolParam(params.get("all"))
  const rawDays = params.get("days")?.trim().toLowerCase()
  let days: number | "all" | undefined
  if (rawDays) {
    if (rawDays === "all") {
      days = "all"
    } else {
      const parsed = Number(rawDays)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
        return { ok: false, detail: `Invalid days value "${rawDays}". Pass a positive integer (1..3650) or "all".` }
      }
      days = parsed
    }
  }
  return {
    ok: true,
    filter: {
      ...(project ? { project } : {}),
      ...(chain ? { chain } : {}),
      ...(includeAuditPlans ? { includeAuditPlans: true } : {}),
      ...(days !== undefined ? { days } : {}),
    },
  }
}

function loadAssetIndex(pageDir: string): ReadonlySet<string> {
  if (!existsSync(pageDir)) return new Set()
  return new Set(readdirSync(pageDir))
}

function formatHostUrl(host: string, port: number): string {
  const formatted = host.includes(":") ? `[${host}]` : host
  return `http://${formatted}:${port}/`
}

/**
 * Start rattorney's strictly read-only, loopback-only task overview Web UI server.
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

  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase()
    const headOnly = method === "HEAD"
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed", allow: ["GET", "HEAD"] }, false, {
        Allow: ALLOWED_METHODS,
      })
      return
    }

    const parsedUrl = new URL(req.url ?? "/", `http://${DEFAULT_UI_HOST}`)
    const pathname = parsedUrl.pathname

    if (pathname === "/healthz") {
      sendJson(res, 200, { ok: true, service: "rattorney", readOnly: true }, headOnly)
      return
    }

    if (pathname === "/api/analytics") {
      const parsedFilter = parseAnalyticsFilter(parsedUrl.searchParams)
      if (!parsedFilter.ok) {
        sendJson(res, 400, { error: "invalid_query", detail: parsedFilter.detail }, headOnly)
        return
      }
      try {
        const stored = await options.store.listTasks()
        const payload = buildTaskAnalytics(
          stored.map((doc) => doc.value),
          parsedFilter.filter,
          now(),
        )
        sendJson(res, 200, payload, headOnly)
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
      try {
        const stored = await options.store.listTasks()
        const payload = buildTaskOverview(
          stored.map((doc) => doc.value),
          parsedFilter.filter,
          now(),
        )
        sendJson(res, 200, payload, headOnly)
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
        const resolvedId = await resolveTaskId(options.store, taskKey)
        const stored = await options.store.listTasks()
        const allTasks = stored.map((doc) => doc.value)
        const found = allTasks.find((task) => task.id === resolvedId)
        if (!found) {
          sendJson(res, 404, { error: "task_not_found", detail: `No task found for "${taskKey}".` }, headOnly)
          return
        }
        sendJson(res, 200, buildTaskDetail(found, allTasks, now()), headOnly)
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
    sendBytes(res, 200, contentType, readFileSync(join(pageDir, assetName)), headOnly)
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
  const boundPort = typeof address === "object" && address !== null ? address.port : port
  let closing: Promise<void> | undefined

  const close = (): Promise<void> => {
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
    closed,
    close,
  }
}
