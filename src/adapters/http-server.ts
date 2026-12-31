import { withRequestContext } from "@cmoniq/cmoniq-logging"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { buildOngoingView } from "../core/ongoing-view.js"
import { WorkEngine, type WorkEngineFocusOptions } from "../core/work-engine.js"
import { MemoryEngine } from "../core/memory-engine.js"
import { contractEngineFor } from "./requirement-lookup.js"
import { StoreUnavailableError, type Store, type StoreHealth } from "../store/types.js"
import {
  isAuthorized,
  resolveHttpCaller,
  validateDistinctHttpTokens,
  type HttpAccess,
  type HttpTokenConfig,
} from "./http-auth.js"
import { type RattorneyMcpDeps } from "./mcp-server.js"
import { createReqflectMount, REQFLECT_PREFIX, type ReqflectMount } from "./reqflect-mount.js"
import { readBody, sendJson } from "./http-answer.js"
import { handleMcpHttpRoute, handleStoreHttpRoute } from "./http-full-routes.js"
import { handleTaskDeliveryRoute } from "./delivery-routes.js"
import { handleSuperviseRoute } from "./supervise-routes.js"
import { handleDecideRoute } from "./decide-routes.js"
import { handleWorkRoute } from "./work-routes.js"
import { isWorkTokenBindingActive, WorkTokenRegistry } from "./work-token-registry.js"

export { isAuthorized }

/** The base the request URL is parsed against - a placeholder that never reaches a response. */
const URL_PARSE_BASE = "http://rattorney.invalid"

/** How long the liveness probe waits for the store before it reports the store as down. */
const HEALTH_TIMEOUT_MS = 2000

export interface RattorneyHttpServerOptions {
  /** The store the service serves - CouchDB in production, the memory store in the tests. */
  store: Store
  /** The bearer token every call except the liveness probe has to carry. */
  token: string
  /** Legacy read-only token restricted strictly to GET `/read/ongoing` (`SRQ-RAT-003`). */
  readToken?: string
  /** Narrow supervision read-only token restricted strictly to GET `/supervise/*` (`SRQ-RAT-199`, `SRQ-RAT-200`). */
  superviseReadToken?: string
  /** Narrow supervision read+write token restricted to `/supervise/*` (`SRQ-RAT-199`, `SRQ-RAT-201`). */
  superviseToken?: string
  /** Narrow decision token restricted strictly to `/decide/*` (`SRQ-RAT-199`, `SRQ-RAT-202`). */
  decideToken?: string
  /** Optional clock provider (tests pin it for deterministic lease expiry checks). */
  now?: () => Date
  /** Optional task-focus controller options (tests inject catalog/publisher). */
  focusOptions?: WorkEngineFocusOptions
  /** The address the service binds (default "0.0.0.0"). */
  host?: string
  /** The port the service listens on (default 8787; 0 asks the system for a free one). */
  port?: number
  /** The path the service is mounted under (default "" - the service owns the whole root). */
  basePath?: string
  /** The session a tool call works on when it names none. */
  defaultSession?: string
  /** The repository root of the checkout the service works in. */
  repoRoot?: string
  ensureSessionWorktree?: (session: string) => string | undefined
  /** The path of the module of reqflect — absent means: look for it beside the service. */
  reqflectModule?: string
  /** Diagnostics sink - stderr in the CLI, a collector in the tests. */
  warn?: (message: string) => void
}

export interface RattorneyHttpServer {
  /** The address a client can use. */
  readonly url: string
  /** The port the service listens on. */
  readonly port: number
  /** The path the service is mounted under. */
  readonly basePath: string
  /** Stop the service and release the port. */
  close(): Promise<void>
}

/** Normalize the mount path: no trailing slash, empty for the root. */
export function normalizeBasePath(basePath: string): string {
  const trimmed = basePath.trim()
  if (!trimmed || trimmed === "/") return ""
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
  return withSlash.replace(/\/+$/, "")
}

/** The path of the request, without the query string. */
function requestPath(req: IncomingMessage): string {
  const raw = req.url ?? "/"
  try {
    return new URL(raw, URL_PARSE_BASE).pathname
  } catch {
    return "/"
  }
}

/** Refuse any caller without full access (403 for narrow tokens, 401 for missing/invalid). */
function refuseWithoutFullAccess(res: ServerResponse, access: HttpAccess, headers?: Record<string, string>): boolean {
  if (access === "full") return false
  sendJson(res, access !== "none" ? 403 : 401, { error: access !== "none" ? "forbidden" : "unauthorized" }, headers)
  return true
}

/** Ask the store how it fares, without letting a hanging store hang the probe. */
async function readStoreHealth(store: Store): Promise<StoreHealth> {
  const timeout = new Promise<StoreHealth>((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, backend: "unknown", detail: `the store did not answer within ${HEALTH_TIMEOUT_MS} ms` }),
      HEALTH_TIMEOUT_MS,
    )
    timer.unref?.()
  })
  try {
    return await Promise.race([store.health(), timeout])
  } catch (err) {
    return {
      ok: false,
      backend: "unknown",
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

/** What the handler of one request needs to know. */
interface RequestContext {
  tokens: HttpTokenConfig
  workTokens: WorkTokenRegistry
  now: () => Date
  basePath: string
  store: Store
  work: WorkEngine
  deps: RattorneyMcpDeps
  /** The mount of reqflect - the routes of the service answer under its prefix as well. */
  reqflect: ReqflectMount
}

/**
 * The request handler of the service.
 *
 * The forwarded headers are never turned into an address: the service answers with paths,
 * never with a URL it assembled out of a header a client controls.
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
): Promise<void> {
  const path = requestPath(req)
  let route = path
  if (ctx.basePath) {
    if (route !== ctx.basePath && !route.startsWith(`${ctx.basePath}/`)) {
      sendJson(res, 404, { error: "not found" })
      return
    }
    route = route.slice(ctx.basePath.length) || "/"
  }

  // Resolve access once in constant time across all static and run-issued work tokens.
  const caller = resolveHttpCaller(req.headers.authorization, ctx.tokens, ctx.workTokens)
  let access = caller.access

  // Validate active claim binding for any run-issued `work` token on every request (`SRQ-RAT-203`).
  if (access === "work" && caller.workBinding) {
    const storedBound = await ctx.store.getTask(caller.workBinding.taskId)
    if (!isWorkTokenBindingActive(storedBound?.value, caller.workBinding, ctx.now().getTime())) {
      ctx.workTokens.revokeHash(caller.workBinding.hash)
      access = "none"
    }
  }

  // The routes of the service answer under the prefix of reqflect as well. The prefix
  // changes the path, never the access: the inner route asks for the access it needs.
  let extraHeaders: Record<string, string> = {}
  const respond = (status: number, body: unknown) => sendJson(res, status, body, extraHeaders, req)
  if (ctx.reqflect.owns(route)) {
    if (route === `${REQFLECT_PREFIX}/feedback` && req.method === "POST") {
      if (refuseWithoutFullAccess(res, access, extraHeaders)) return
      const body = await readBody(req)
      if (!body.ok) {
        sendJson(res, 413, { error: { kind: "invalid_request", message: "The request body is too large." } })
        return
      }
      const answer = await ctx.reqflect.feedback({
        method: req.method,
        path: route,
        headers: req.headers,
        body: body.text,
      })
      if (!answer) {
        sendJson(res, 404, { error: { kind: "not_found", message: "reqflect is not installed." } })
        return
      }
      res.writeHead(answer.status, answer.headers)
      res.end(answer.body)
      return
    }
    const inner = ctx.reqflect.innerRoute(route)
    if (inner === undefined) {
      if (refuseWithoutFullAccess(res, access, extraHeaders)) return
      respond(404, { error: "not found" })
      return
    }
    route = inner
    extraHeaders = ctx.reqflect.headers(inner)
  }

  if (route === "/health" && req.method === "GET") {
    const health = await readStoreHealth(ctx.store)
    respond(200, {
      ok: true,
      service: "rattorney",
      backend: health.backend,
      uptimeSeconds: Math.round(process.uptime()),
      // The liveness probe carries no detail: the endpoint of the store and the reason it is
      // down belong to the authenticated probe.
      store: { ok: health.ok },
    })
    return
  }

  if (route === "/read/ongoing" && req.method === "GET") {
    if (access === "none") {
      respond(401, { error: "unauthorized" })
      return
    }
    if (access !== "read" && access !== "full") {
      respond(403, { error: "forbidden" })
      return
    }
    // The ongoing work is the one thing the read-only access may read. The service
    // reduces the records itself: no client ever sees the texts of the messages.
    respond(200, await buildOngoingView(ctx.store))
    return
  }

  // Before the supervision routes, because the record of a merge also has an address under `/supervise`.
  if (await handleTaskDeliveryRoute(req, res, route, access, ctx.store, extraHeaders)) {
    return
  }

  if (await handleSuperviseRoute(req, res, route, access, ctx.store, ctx.work, ctx.now, extraHeaders)) {
    return
  }

  if (await handleDecideRoute(req, res, route, access, ctx.store, ctx.work, ctx.now, extraHeaders)) {
    return
  }

  const effectiveCaller = access === "work" ? caller : { access }
  if (await handleWorkRoute(req, res, route, effectiveCaller, ctx.store, ctx.work, ctx.workTokens, ctx.now, extraHeaders)) {
    return
  }

  if (route === "/health/store" && req.method === "GET") {
    if (refuseWithoutFullAccess(res, access, extraHeaders)) return
    const health = await readStoreHealth(ctx.store)
    respond(health.ok ? 200 : 503, health)
    return
  }

  if (route === "/mcp" && req.method === "POST") {
    if (refuseWithoutFullAccess(res, access, extraHeaders)) return
    await handleMcpHttpRoute(req, res, ctx.deps, extraHeaders, respond)
    return
  }

  if (route.startsWith("/store/") && req.method === "POST") {
    if (refuseWithoutFullAccess(res, access, extraHeaders)) return
    await handleStoreHttpRoute(req, route, ctx.store, respond)
    return
  }

  if (access === "none") {
    respond(401, { error: "unauthorized" })
    return
  }
  if (access !== "full") {
    respond(403, { error: "forbidden" })
    return
  }
  respond(404, { error: "not found" })
}

/**
 * Start the authenticated HTTP service.
 *
 * The service answers `/health` (liveness), `/health/store` (the store's own health),
 * `/mcp` (the MCP tools over JSON-RPC), `/store/<op>` (the store operations) and
 * `/read/ongoing` (the work that is in flight). Everything but the liveness probe needs
 * the bearer token - and the read-only access may only read the ongoing work.
 */
export async function startRattorneyHttpServer(
  options: RattorneyHttpServerOptions,
): Promise<RattorneyHttpServer> {
  const apiToken = options.token.trim()
  if (!apiToken) {
    throw new Error("The service needs an API token: without one no call could be answered.")
  }
  const readToken = options.readToken?.trim() || undefined
  const superviseReadToken = options.superviseReadToken?.trim() || undefined
  const superviseToken = options.superviseToken?.trim() || undefined
  const decideToken = options.decideToken?.trim() || undefined
  const tokens: HttpTokenConfig = {
    token: apiToken,
    ...(readToken ? { readToken } : {}),
    ...(superviseReadToken ? { superviseReadToken } : {}),
    ...(superviseToken ? { superviseToken } : {}),
    ...(decideToken ? { decideToken } : {}),
  }
  validateDistinctHttpTokens(tokens)
  const basePath = normalizeBasePath(options.basePath ?? "")
  const work = new WorkEngine(options.store, undefined, options.focusOptions)
  const workTokens = new WorkTokenRegistry()
  const now = options.now ?? (() => new Date())
  const deps: RattorneyMcpDeps = {
    engine: contractEngineFor(options.store, options.repoRoot ?? process.cwd(), work),
    store: options.store,
    work,
    memories: new MemoryEngine(options.store),
    defaultSession: options.defaultSession ?? "rattorney-http",
    networkService: true,
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
    ...(options.ensureSessionWorktree ? { ensureSessionWorktree: options.ensureSessionWorktree } : {}),
    warn: options.warn ?? (() => {}),
  }
  // The mount of reqflect is built before the service listens: the routes of the service
  // answer under its prefix as well, and one of them - the feedback - belongs to it.
  const reqflect = await createReqflectMount({
    ...(options.reqflectModule ? { modulePath: options.reqflectModule } : {}),
    ...(options.repoRoot ? { root: options.repoRoot } : {}),
    env: process.env,
  })

  const server = createServer((req, res) => {
    // The trace of the caller travels with the request: every line of the service carries it.
    void withRequestContext(req.headers, () =>
      handleRequest(req, res, { tokens, workTokens, now, basePath, store: options.store, work, deps, reqflect }),
    ).catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      const unavailable = err instanceof StoreUnavailableError
      const status = unavailable ? 503 : 500
      const kind = unavailable ? "unavailable" : "internal"
      deps.warn?.(`[rattorney-http] ${req.method ?? "UNKNOWN"} ${requestPath(req)} -> HTTP ${status} (${kind}): ${message}`)
      if (!res.headersSent) {
        sendJson(res, status, { error: { kind, message } })
      } else {
        res.end()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once("error", onError)
    server.listen(options.port ?? 8787, options.host ?? "0.0.0.0", () => {
      server.off("error", onError)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : (options.port ?? 8787)
  // A client cannot reach 0.0.0.0 - the address in the answer is the loopback of the same host.
  const host = options.host ?? "0.0.0.0"
  const clientHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host

  return {
    url: `http://${clientHost}:${port}${basePath}`,
    port,
    basePath,
    close: async () => {
      // An idle keep-alive connection would hold the close open, so it is ended first.
      server.closeIdleConnections?.()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}
