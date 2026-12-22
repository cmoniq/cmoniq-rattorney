import { withRequestContext } from "@cmoniq/cmoniq-logging"
import { createHash, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { buildOngoingView } from "../core/ongoing-view.js"
import { WorkEngine } from "../core/work-engine.js"
import { MemoryEngine } from "../core/memory-engine.js"
import { contractEngineFor } from "./requirement-lookup.js"
import type { Store, StoreHealth } from "../store/types.js"
import { handleRattorneyMcpRequest, type JsonRpcRequest, type RattorneyMcpDeps } from "./mcp-server.js"
import { createReqflectMount, REQFLECT_PREFIX, type ReqflectMount } from "./reqflect-mount.js"
import { readBody, sendJson } from "./http-answer.js"
import { runStoreOperation } from "./store-rpc.js"

/** The base the request URL is parsed against - a placeholder that never reaches a response. */
const URL_PARSE_BASE = "http://rattorney.invalid"

/** How long the liveness probe waits for the store before it reports the store as down. */
const HEALTH_TIMEOUT_MS = 2000

export interface RattorneyHttpServerOptions {
  /** The store the service serves - CouchDB in production, the memory store in the tests. */
  store: Store
  /** The bearer token every call except the liveness probe has to carry. */
  token: string
  /**
   * A second, read-only access.
   *
   * It may read the ongoing work and nothing else: not the tools of the agent, not the
   * operations of the store, not the health of the store. Without it the service does not
   * know the read-only access at all - that is the way back to the old version.
   */
  readToken?: string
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

/**
 * Whether the request carries the service token.
 *
 * Both sides are hashed before the comparison: `timingSafeEqual` refuses two buffers of
 * different lengths, and a length check would leak the length of the token.
 */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header) return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  const given = createHash("sha256").update(match[1].trim()).digest()
  const expected = createHash("sha256").update(token).digest()
  return timingSafeEqual(given, expected)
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

/** What a caller may do with the service. */
type Access = "none" | "read" | "full"

/**
 * What the caller may do.
 *
 * The service has two accesses: the full one, which is the service token, and the
 * read-only one, which may read the ongoing work and nothing else. A caller that carries
 * neither is nobody.
 */
function accessOf(header: string | undefined, ctx: RequestContext): Access {
  if (isAuthorized(header, ctx.token)) return "full"
  if (ctx.readToken && isAuthorized(header, ctx.readToken)) return "read"
  return "none"
}

/**
 * Refuse a call that needs the full access.
 *
 * The read-only access is refused with "forbidden": it exists, it is just too small. A
 * caller without any access is refused with "unauthorized". Neither answer names an access.
 */
function refuseWithoutFullAccess(
  res: ServerResponse,
  access: Access,
  headers?: Record<string, string>,
): boolean {
  if (access === "full") return false
  if (access === "read") {
    sendJson(res, 403, { error: "forbidden" }, headers)
    return true
  }
  sendJson(res, 401, { error: "unauthorized" }, headers)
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
  token: string
  /** The second, read-only access - absent when the service has none. */
  readToken?: string
  basePath: string
  store: Store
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

  // The access of the caller is decided once, before any route answers: the read-only
  // access may read the ongoing work and nothing else, and every route asks for the
  // access it needs.
  const access = accessOf(req.headers.authorization, ctx)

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
    // The ongoing work is the one thing the read-only access may read. The service
    // reduces the records itself: no client ever sees the texts of the messages.
    respond(200, await buildOngoingView(ctx.store))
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
    const body = await readBody(req)
    if (!body.ok) {
      respond(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "The request body is too large." } })
      return
    }
    let parsed: unknown
    try {
      parsed = body.text.trim() ? JSON.parse(body.text) : null
    } catch {
      respond(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      })
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as JsonRpcRequest).method !== "string") {
      respond(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: a JSON-RPC 2.0 object with a method is expected." },
      })
      return
    }
    const response = await handleRattorneyMcpRequest(parsed as JsonRpcRequest, ctx.deps)
    if (!response) {
      // A notification carries no answer - the caller is not waiting for one.
      res.writeHead(204, extraHeaders)
      res.end()
      return
    }
    respond(200, response)
    return
  }

  if (route.startsWith("/store/") && req.method === "POST") {
    if (refuseWithoutFullAccess(res, access, extraHeaders)) return
    const op = decodeURIComponent(route.slice("/store/".length))
    const body = await readBody(req)
    if (!body.ok) {
      respond(413, { error: { kind: "invalid_request", message: "The request body is too large." } })
      return
    }
    let args: Record<string, unknown> = {}
    if (body.text.trim()) {
      try {
        const parsed = JSON.parse(body.text) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>
        } else {
          respond(400, { error: { kind: "invalid_request", message: "The arguments must be a JSON object." } })
          return
        }
      } catch {
        respond(400, { error: { kind: "invalid_request", message: "Parse error: invalid JSON" } })
        return
      }
    }
    const outcome = await runStoreOperation(op, args, ctx.store)
    respond(outcome.status, outcome.body)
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
  const basePath = normalizeBasePath(options.basePath ?? "")
  const work = new WorkEngine(options.store)
  const deps: RattorneyMcpDeps = {
    engine: contractEngineFor(options.store, options.repoRoot ?? process.cwd(), work),
    store: options.store,
    work,
    memories: new MemoryEngine(options.store),
    defaultSession: options.defaultSession ?? "rattorney-http",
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
      handleRequest(req, res, { token: apiToken, ...(readToken ? { readToken } : {}), basePath, store: options.store, deps, reqflect }),
    ).catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, 500, { error: { kind: "internal", message } })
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
