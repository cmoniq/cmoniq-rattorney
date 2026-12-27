import type { IncomingMessage, ServerResponse } from "node:http"
import type { Store } from "../store/types.js"
import { SECURITY_HEADERS, sendJson, sendStoreUnavailable } from "./http-helpers.js"
import { buildLiveRequestsOverview, type LiveRequestsResponse } from "./requests-model.js"
import { buildSessionTimeline } from "./session-model.js"

const REQUEST_STREAM_POLL_MS = 2_000
const REQUEST_STREAM_HEARTBEAT_MS = 15_000

export interface RequestsRouteController {
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    headOnly: boolean,
  ): Promise<boolean>
  closeAll(): void
}

/** Create read-only `/api/requests` snapshot and `/api/requests/stream` SSE route handlers. */
export function createRequestsRouteController(
  store: Store,
  now: () => number,
): RequestsRouteController {
  const sseClients = new Set<{ stop: () => void }>()

  const readLiveRequests = async (): Promise<LiveRequestsResponse> => {
    const messages = await store.listAllMessages({ openOnly: true })
    return buildLiveRequestsOverview(messages, now())
  }

  return {
    async handle(req, res, pathname, headOnly): Promise<boolean> {
      if (pathname === "/api/requests") {
        try {
          const payload = await readLiveRequests()
          sendJson(res, 200, payload, headOnly, {}, req.headers["accept-encoding"])
        } catch (err) {
          sendStoreUnavailable(res, err, headOnly)
        }
        return true
      }

      if (pathname.startsWith("/api/sessions/")) {
        const rawSegment = pathname.slice("/api/sessions/".length)
        if (!rawSegment || rawSegment.includes("/")) {
          sendJson(res, 404, { error: "not_found" }, headOnly)
          return true
        }
        let sessionId: string
        try {
          sessionId = decodeURIComponent(rawSegment)
        } catch {
          sendJson(res, 400, { error: "invalid_session_id", detail: "Session identifier is not valid URI encoding." }, headOnly)
          return true
        }
        try {
          const messages = await store.listMessagesBySession(sessionId)
          if (messages.length === 0) {
            sendJson(res, 404, { error: "session_not_found", detail: `No messages found for session "${sessionId}".` }, headOnly)
            return true
          }
          sendJson(
            res,
            200,
            buildSessionTimeline(sessionId, messages, now()),
            headOnly,
            {},
            req.headers["accept-encoding"],
          )
        } catch (err) {
          sendStoreUnavailable(res, err, headOnly)
        }
        return true
      }

      if (pathname !== "/api/requests/stream") return false

      if (headOnly) {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
        })
        res.end()
        return true
      }

      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      })
      res.write("retry: 3000\n\n")

      let lastDigest: string | undefined
      let closedClient = false
      let inFlight = false

      const pushSnapshot = async (): Promise<void> => {
        if (closedClient || inFlight) return
        inFlight = true
        try {
          const payload = await readLiveRequests()
          if (closedClient) return
          if (payload.digest !== lastDigest) {
            lastDigest = payload.digest
            res.write(`event: requests\ndata: ${JSON.stringify(payload)}\n\n`)
          }
        } catch (err) {
          if (closedClient) return
          const detail = err instanceof Error ? err.message : String(err)
          res.write(`event: error\ndata: ${JSON.stringify({ error: "store_unavailable", detail })}\n\n`)
        } finally {
          inFlight = false
        }
      }

      const pollTimer = setInterval(() => {
        void pushSnapshot()
      }, REQUEST_STREAM_POLL_MS)
      const heartbeatTimer = setInterval(() => {
        if (!closedClient) res.write(": keep-alive\n\n")
      }, REQUEST_STREAM_HEARTBEAT_MS)

      const client = {
        stop: () => {
          if (closedClient) return
          closedClient = true
          clearInterval(pollTimer)
          clearInterval(heartbeatTimer)
          sseClients.delete(client)
          if (!res.writableEnded) res.end()
        },
      }
      sseClients.add(client)
      req.on("close", client.stop)
      res.on("close", client.stop)
      await pushSnapshot()
      return true
    },

    closeAll(): void {
      for (const client of [...sseClients]) client.stop()
    },
  }
}
