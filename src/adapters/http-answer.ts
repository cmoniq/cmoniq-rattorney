import type { IncomingMessage, ServerResponse } from "node:http"
import { gzipSync } from "node:zlib"

/**
 * The answers of the HTTP service: the body it reads and the body it writes.
 *
 * The helpers live in a module of their own: the service grows with the routes it
 * answers, and the way it reads and writes stays the way it is.
 */

/** The largest request body the service accepts (a task body or a memory corpus). */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/** The smallest JSON answer worth gzip-compressing over the wire. */
const GZIP_MIN_BYTES = 4096

/** Whether the caller accepts gzip-encoded answers (honouring `q=0` refusals). */
export function acceptsGzip(req: IncomingMessage | undefined): boolean {
  const raw = req?.headers["accept-encoding"]
  const header = Array.isArray(raw) ? raw.join(",") : raw
  if (!header) return false
  for (const part of header.split(",")) {
    const [encoding, ...params] = part.trim().toLowerCase().split(";")
    if (encoding?.trim() !== "gzip") continue
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="))
    if (qParam !== undefined && Number(qParam.slice(2)) === 0) return false
    return true
  }
  return false
}

/** Read the request body, refusing a body that is too large. */
export async function readBody(req: IncomingMessage): Promise<{ ok: true; text: string } | { ok: false }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) return { ok: false }
    chunks.push(buffer)
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") }
}

/** Answer with a JSON body, gzip-compressed when the caller accepts it and the payload is large. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
  req?: IncomingMessage,
): void {
  const raw = Buffer.from(JSON.stringify(body ?? null), "utf8")
  const compress = raw.length >= GZIP_MIN_BYTES && acceptsGzip(req)
  const payload = compress ? gzipSync(raw) : raw
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    ...(compress ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    ...(headers ?? {}),
  })
  res.end(payload)
}
