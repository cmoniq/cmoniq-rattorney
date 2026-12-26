import { existsSync, readdirSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { gzipSync } from "node:zlib"

const GZIP_MIN_BYTES = 1024

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
}

export const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
}

export function sendBytes(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: Buffer | string,
  headOnly: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
  acceptEncoding?: string | string[],
): void {
  const encodingHeader = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : (acceptEncoding ?? "")
  const rawBuffer = typeof body === "string" ? Buffer.from(body, "utf8") : body
  const useGzip =
    !headOnly && rawBuffer.byteLength >= GZIP_MIN_BYTES && /\bgzip\b/i.test(encodingHeader)
  const payload = useGzip ? gzipSync(rawBuffer, { level: 6 }) : rawBuffer
  res.writeHead(status, {
    "Content-Type": contentType,
    ...SECURITY_HEADERS,
    ...(useGzip ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    ...extraHeaders,
  })
  res.end(headOnly ? "" : payload)
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headOnly: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
  acceptEncoding?: string | string[],
): void {
  sendBytes(
    res,
    status,
    "application/json; charset=utf-8",
    JSON.stringify(payload),
    headOnly,
    extraHeaders,
    acceptEncoding,
  )
}

export function sendStoreUnavailable(res: ServerResponse, err: unknown, headOnly: boolean): void {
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

export function loadAssetIndex(pageDir: string): ReadonlySet<string> {
  if (!existsSync(pageDir)) return new Set()
  return new Set(readdirSync(pageDir))
}

export function formatHostUrl(host: string, port: number): string {
  const formatted = host.includes(":") ? `[${host}]` : host
  return `http://${formatted}:${port}/`
}

/** Generation-keyed small memo cache (auto-clears whenever `gen` advances). */
export function createGenMemo<T>(maxEntries = 8): {
  getOrCompute(enabled: boolean, gen: number, key: string, compute: () => T): T
} {
  let currentGen = -1
  const entries = new Map<string, T>()
  return {
    getOrCompute(enabled, gen, key, compute) {
      if (!enabled) return compute()
      if (currentGen !== gen) {
        entries.clear()
        currentGen = gen
      }
      const existing = entries.get(key)
      if (existing) return existing
      const built = compute()
      if (entries.size >= maxEntries) entries.clear()
      entries.set(key, built)
      return built
    },
  }
}
