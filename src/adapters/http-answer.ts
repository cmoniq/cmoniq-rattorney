import type { IncomingMessage, ServerResponse } from "node:http"

/**
 * The answers of the HTTP service: the body it reads and the body it writes.
 *
 * The helpers live in a module of their own: the service grows with the routes it
 * answers, and the way it reads and writes stays the way it is.
 */

/** The largest request body the service accepts (a task body or a memory corpus). */
const MAX_BODY_BYTES = 4 * 1024 * 1024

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

/** Answer with a JSON body. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  const payload = JSON.stringify(body ?? null)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...(headers ?? {}),
  })
  res.end(payload)
}
