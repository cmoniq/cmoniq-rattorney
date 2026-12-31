import { timingSafeEqual } from "node:crypto"
import type { IncomingMessage } from "node:http"

const MAX_LAUNCH_BODY_BYTES = 32 * 1024
const MAX_LAUNCH_TASKS = 10
const MAX_MODEL_CHARS = 160
const MAX_EXTRA_CHARS = 4_000
const MAX_PROMPT_OVERRIDE_CHARS = 16_000
const HTTP_DEFAULT_PORT = "80"
const HTTPS_DEFAULT_PORT = "443"
const PROXIED_LOCALHOST_HOSTNAME = "rattorney.localhost"
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export type GuardResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export type LaunchBodyResult =
  | {
      readonly ok: true
      readonly taskId: string
      readonly taskIds: readonly string[]
      readonly ide: string
      readonly model?: string
      readonly effort?: string
      readonly mode?: string
      readonly extraInstructions?: string
      readonly promptOverride?: string
    }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

function parseHostHeader(rawHost: string | undefined): { hostname: string; port: string } | undefined {
  if (!rawHost) return undefined
  const trimmed = rawHost.trim()
  if (!trimmed || /[\s/?#@]/.test(trimmed)) return undefined
  try {
    const parsed = new URL(`http://${trimmed}`)
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return undefined
    }
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port }
  } catch {
    return undefined
  }
}

function isPermittedProxiedOrigin(req: IncomingMessage, originHost: string, originPort: string): boolean {
  if (originHost !== PROXIED_LOCALHOST_HOSTNAME) return false
  const rawProto = req.headers["x-forwarded-proto"]
  if (Array.isArray(rawProto)) return false
  if (typeof rawProto === "string" && rawProto.trim() !== "" && rawProto.trim().toLowerCase() !== "http") {
    return false
  }
  const rawForwardedHost = req.headers["x-forwarded-host"]
  if (typeof rawForwardedHost !== "string") return false
  const forwardedHost = parseHostHeader(rawForwardedHost)
  if (!forwardedHost || forwardedHost.hostname !== PROXIED_LOCALHOST_HOSTNAME) return false
  const forwardedPort = forwardedHost.port || HTTP_DEFAULT_PORT
  return forwardedPort === originPort
}

function tokensMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Enforce strict local-only security on `POST /api/launch` and other guarded UI mutations:
 * loopback Host header, same-origin loopback (or proxied `rattorney.localhost`) Origin/Sec-Fetch-Site,
 * and constant-time CSRF token.
 */
export function validateLaunchRequest(
  req: IncomingMessage,
  boundPort: number,
  csrfToken: string,
): GuardResult {
  const hostParsed = parseHostHeader(req.headers.host)
  if (
    !hostParsed ||
    !LOOPBACK_HOSTNAMES.has(hostParsed.hostname) ||
    (hostParsed.port && hostParsed.port !== String(boundPort))
  ) {
    return {
      ok: false,
      status: 403,
      error: "forbidden_host",
      detail: "Launch requests must target this loopback host and port.",
    }
  }

  const fetchSite = req.headers["sec-fetch-site"]
  if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") {
    return {
      ok: false,
      status: 403,
      error: "forbidden_origin",
      detail: `Cross-site launch request refused (Sec-Fetch-Site: ${fetchSite}).`,
    }
  }

  const originHeader = req.headers.origin
  if (typeof originHeader === "string" && originHeader.trim() !== "") {
    const trimmedOrigin = originHeader.trim()
    let originUrl: URL
    try {
      originUrl = new URL(trimmedOrigin)
    } catch {
      return { ok: false, status: 403, error: "forbidden_origin", detail: "Malformed Origin header." }
    }
    if (
      trimmedOrigin.endsWith("/") ||
      originUrl.username !== "" ||
      originUrl.password !== "" ||
      originUrl.pathname !== "/" ||
      originUrl.search !== "" ||
      originUrl.hash !== ""
    ) {
      return { ok: false, status: 403, error: "forbidden_origin", detail: "Malformed Origin header." }
    }
    const originHost = originUrl.hostname.toLowerCase()
    const originPort = originUrl.port || (originUrl.protocol === "https:" ? HTTPS_DEFAULT_PORT : HTTP_DEFAULT_PORT)
    const isDirectLoopbackOrigin =
      originUrl.protocol === "http:" && LOOPBACK_HOSTNAMES.has(originHost) && originPort === String(boundPort)
    const isProxiedLoopbackOrigin =
      originUrl.protocol === "http:" && isPermittedProxiedOrigin(req, originHost, originPort)
    if (!isDirectLoopbackOrigin && !isProxiedLoopbackOrigin) {
      return {
        ok: false,
        status: 403,
        error: "forbidden_origin",
        detail: `Origin "${originHeader}" is not permitted for this local rattorney UI instance.`,
      }
    }
  }

  const tokenHeader = req.headers["x-csrf-token"]
  const provided = typeof tokenHeader === "string" ? tokenHeader.trim() : ""
  if (!provided || !tokensMatch(provided, csrfToken)) {
    return {
      ok: false,
      status: 403,
      error: "invalid_csrf",
      detail: "Missing or invalid X-CSRF-Token header.",
    }
  }

  return { ok: true }
}

/** Read and validate `{ taskId, ide }` JSON body for `POST /api/launch` with a strict size limit. */
export async function readLaunchJsonBody(req: IncomingMessage): Promise<LaunchBodyResult> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finish = (result: LaunchBodyResult): void => {
      if (done) return
      done = true
      resolveBody(result)
    }

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      total += buf.length
      if (total > MAX_LAUNCH_BODY_BYTES) {
        finish({ ok: false, status: 413, error: "payload_too_large", detail: "Launch request body exceeds 32 KiB." })
        req.resume()
        return
      }
      chunks.push(buf)
    })

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim()
      if (!raw) {
        finish({ ok: false, status: 400, error: "invalid_body", detail: "Launch request requires a JSON body." })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json", detail: "Launch request body is not valid JSON." })
        return
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish({ ok: false, status: 400, error: "invalid_body", detail: "Launch request body must be a JSON object." })
        return
      }
      const record = parsed as Record<string, unknown>
      const taskIds: string[] = []
      const seen = new Set<string>()
      const addId = (rawId: unknown): void => {
        if (typeof rawId !== "string") return
        const trimmed = rawId.trim()
        if (!trimmed || seen.has(trimmed)) return
        seen.add(trimmed)
        taskIds.push(trimmed)
      }
      if (Array.isArray(record.taskIds)) {
        for (const item of record.taskIds) addId(item)
      }
      addId(record.taskId)

      const ide = typeof record.ide === "string" ? record.ide.trim() : ""
      if (taskIds.length === 0) {
        finish({
          ok: false,
          status: 400,
          error: "missing_task_id",
          detail: "Field `taskId` or non-empty `taskIds` is required.",
        })
        return
      }
      if (taskIds.length > MAX_LAUNCH_TASKS) {
        finish({
          ok: false,
          status: 400,
          error: "too_many_tasks",
          detail: `At most ${MAX_LAUNCH_TASKS} tasks can be combined in one launch.`,
        })
        return
      }
      if (!ide) {
        finish({ ok: false, status: 400, error: "missing_ide", detail: "Field `ide` is required." })
        return
      }

      const model = typeof record.model === "string" ? record.model.trim() : ""
      if (model.length > MAX_MODEL_CHARS || /[\r\n\0]/.test(model)) {
        finish({
          ok: false,
          status: 400,
          error: "invalid_model",
          detail: `Field \`model\` must be a single line of at most ${MAX_MODEL_CHARS} characters.`,
        })
        return
      }
      const effort = typeof record.effort === "string" ? record.effort.trim() : ""
      const mode = typeof record.mode === "string" ? record.mode.trim() : ""
      const extraInstructions = typeof record.extraInstructions === "string" ? record.extraInstructions.trim() : ""
      if (extraInstructions.length > MAX_EXTRA_CHARS) {
        finish({
          ok: false,
          status: 400,
          error: "invalid_extra_instructions",
          detail: `Field \`extraInstructions\` exceeds ${MAX_EXTRA_CHARS} characters.`,
        })
        return
      }
      const promptOverride = typeof record.promptOverride === "string" ? record.promptOverride.trim() : ""
      if (promptOverride.length > MAX_PROMPT_OVERRIDE_CHARS) {
        finish({
          ok: false,
          status: 400,
          error: "invalid_prompt_override",
          detail: `Field \`promptOverride\` exceeds ${MAX_PROMPT_OVERRIDE_CHARS} characters.`,
        })
        return
      }

      finish({
        ok: true,
        taskId: taskIds[0]!,
        taskIds,
        ide,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(mode ? { mode } : {}),
        ...(extraInstructions ? { extraInstructions } : {}),
        ...(promptOverride ? { promptOverride } : {}),
      })
    })

    req.on("error", (err) => {
      finish({ ok: false, status: 400, error: "read_error", detail: err.message })
    })
  })
}

/** Inject the per-server CSRF token `<meta>` tag into served `index.html`. */
export function injectCsrfMeta(html: string, csrfToken: string): string {
  const tag = `  <meta name="rattorney-csrf" content="${csrfToken}">\n`
  const headClose = html.indexOf("</head>")
  if (headClose === -1) return `${tag}${html}`
  return `${html.slice(0, headClose)}${tag}${html.slice(headClose)}`
}
