import type { IncomingMessage, ServerResponse } from "node:http"
import { UI_REFUSED } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import { sendJson } from "./http-helpers.js"
import { validateLaunchRequest } from "./launch-guard.js"

const MAX_ACTION_BODY_BYTES = 16 * 1024

export type JsonBodyResult =
  | { readonly ok: true; readonly record: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }

export function parseInnerSegment(pathname: string, prefix: string, suffix: string): string | undefined {
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return undefined
  const inner = pathname.slice(prefix.length, pathname.length - suffix.length)
  if (!inner || inner.includes("/")) return undefined
  return inner
}

export async function readStrictJsonObject(
  req: IncomingMessage,
  allowedKeys: ReadonlySet<string>,
  allowEmpty = false,
): Promise<JsonBodyResult> {
  return await new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const finish = (result: JsonBodyResult): void => {
      if (done) return
      done = true
      resolveBody(result)
    }
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      total += buf.length
      if (total > MAX_ACTION_BODY_BYTES) {
        finish({ ok: false, status: 413, error: "payload_too_large", detail: "Request body exceeds 16 KiB." })
        req.resume()
        return
      }
      chunks.push(buf)
    })
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim()
      if (!raw) {
        if (allowEmpty) {
          finish({ ok: true, record: {} })
          return
        }
        finish({ ok: false, status: 400, error: "invalid_body", detail: "Request requires a JSON object body." })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json", detail: "Request body is not valid JSON." })
        return
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish({ ok: false, status: 400, error: "invalid_body", detail: "Request body must be a JSON object." })
        return
      }
      const record = parsed as Record<string, unknown>
      const unknown = Object.keys(record).filter((k) => record[k] !== undefined && !allowedKeys.has(k))
      if (unknown.length > 0) {
        finish({
          ok: false,
          status: 400,
          error: "unknown_fields",
          detail: `Unsupported field(s): ${unknown.join(", ")}. Allowed: ${[...allowedKeys].join(", ")}.`,
        })
        return
      }
      finish({ ok: true, record })
    })
    req.on("error", (err) => finish({ ok: false, status: 400, error: "read_error", detail: err.message }))
  })
}

export function logActionRefusal(
  method: string,
  pathname: string,
  status: number,
  error: string,
  detail: string,
  extra: Record<string, string> = {},
): void {
  getLogger().warn(`UI action refused (${status} ${error}): ${detail}`, {
    event: UI_REFUSED,
    method,
    path: pathname,
    status,
    error,
    ...extra,
  })
}

export function requirePostAndCsrf(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  getBoundPort: () => number,
  csrfToken: string,
): boolean {
  const method = (req.method ?? "GET").toUpperCase()
  if (method !== "POST") {
    logActionRefusal(method, pathname, 405, "method_not_allowed", `Method ${method} is not allowed on ${pathname}.`)
    sendJson(res, 405, { error: "method_not_allowed", allow: ["POST"] }, method === "HEAD", { Allow: "POST" })
    return false
  }
  const guard = validateLaunchRequest(req, getBoundPort(), csrfToken)
  if (!guard.ok) {
    logActionRefusal(method, pathname, guard.status, guard.error, guard.detail)
    sendJson(res, guard.status, { error: guard.error, detail: guard.detail }, false)
    return false
  }
  return true
}
