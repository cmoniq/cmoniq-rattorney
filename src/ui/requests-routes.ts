import type { IncomingMessage, ServerResponse } from "node:http"
import type { MessageRecord } from "../core/model.js"
import { expireIdleNoReplyDefaults } from "../core/no-reply-expiry.js"
import { mutateMessageRecord } from "../core/record-mutation.js"
import type { Store } from "../store/types.js"
import { SECURITY_HEADERS, sendJson, sendStoreUnavailable } from "./http-helpers.js"
import {
  buildLiveRequestsOverview,
  type LiveRequestTagLookup,
  type LiveRequestsResponse,
} from "./requests-model.js"
import { buildSessionTimeline, type SessionTimelineResponse } from "./session-model.js"

const REQUEST_STREAM_POLL_MS = 2_000
const REQUEST_STREAM_HEARTBEAT_MS = 15_000

export interface RequestsRouteOptions {
  readonly readTaskTags?: () => Promise<ReadonlyMap<string, readonly string[]>>
  readonly readIncidentTags?: () => Promise<ReadonlyMap<string, readonly string[]>>
  readonly enrichLiveRequests?: (
    payload: LiveRequestsResponse,
    messages: readonly MessageRecord[],
  ) => Promise<LiveRequestsResponse>
  readonly enrichSessionTimeline?: (
    payload: SessionTimelineResponse,
    messages: readonly MessageRecord[],
  ) => Promise<SessionTimelineResponse>
}

/** Build fail-open cached tag map readers from UI task/incident snapshot sources. */
export function makeTagMapReaders(
  readTasks: () => Promise<readonly { readonly id: string; readonly tags?: readonly string[] }[]>,
  readIncidents: () => Promise<readonly { readonly id: string; readonly tags?: readonly string[] }[]>,
): RequestsRouteOptions {
  const toTagMap = (items: readonly { readonly id: string; readonly tags?: readonly string[] }[]) => {
    const map = new Map<string, readonly string[]>()
    for (const item of items) {
      if (item.tags && item.tags.length > 0) map.set(item.id, item.tags)
    }
    return map
  }
  return {
    readTaskTags: async () => toTagMap(await readTasks()),
    readIncidentTags: async () => toTagMap(await readIncidents()),
  }
}

export interface RequestsRouteController {
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    headOnly: boolean,
  ): Promise<boolean>
  closeAll(): void
}

async function resolveTagLookup(
  store: Store,
  messages: Awaited<ReturnType<Store["listAllMessages"]>>,
  options?: RequestsRouteOptions,
): Promise<LiveRequestTagLookup> {
  const neededTaskIds = new Set<string>()
  const neededIncidentIds = new Set<string>()
  for (const msg of messages) {
    for (const req of msg.requests ?? []) {
      const taskId = req.reading?.taskId?.trim()
      if (taskId) neededTaskIds.add(taskId)
      const incidentId = req.reading?.incidentId?.trim()
      if (incidentId) neededIncidentIds.add(incidentId)
    }
  }
  if (neededTaskIds.size === 0 && neededIncidentIds.size === 0) return {}

  const taskTags = new Map<string, readonly string[]>()
  const incidentTags = new Map<string, readonly string[]>()

  if (neededTaskIds.size > 0) {
    try {
      if (options?.readTaskTags) {
        const cached = await options.readTaskTags()
        for (const id of neededTaskIds) {
          const tags = cached.get(id)
          if (tags && tags.length > 0) taskTags.set(id, tags)
        }
      } else {
        const docs = await store.listTasks({ ids: [...neededTaskIds] })
        for (const doc of docs) {
          if (doc.value.tags && doc.value.tags.length > 0) taskTags.set(doc.value.id, doc.value.tags)
        }
      }
    } catch {
      // Fail open on tag enrichment so Live Requests stays available even during shared-store hiccups.
    }
  }

  if (neededIncidentIds.size > 0) {
    try {
      if (options?.readIncidentTags) {
        const cached = await options.readIncidentTags()
        for (const id of neededIncidentIds) {
          const tags = cached.get(id)
          if (tags && tags.length > 0) incidentTags.set(id, tags)
        }
      } else {
        for (const id of neededIncidentIds) {
          const doc = await store.getIncident(id)
          if (doc?.value.tags && doc.value.tags.length > 0) incidentTags.set(id, doc.value.tags)
        }
      }
    } catch {
      // Fail open on tag enrichment.
    }
  }

  return { taskTags, incidentTags }
}

/** Create read-only `/api/requests` snapshot and `/api/requests/stream` SSE route handlers. */
export function createRequestsRouteController(
  store: Store,
  now: () => number,
  options?: RequestsRouteOptions,
): RequestsRouteController {
  const sseClients = new Set<{ stop: () => void }>()

  const readLiveRequests = async (): Promise<LiveRequestsResponse> => {
    try {
      await expireIdleNoReplyDefaults({
        store,
        changeRecord: (id, mutate) => mutateMessageRecord(store, id, mutate),
        options: { nowMs: now() },
      })
    } catch {
      // Fail open on lazy expiry so Live Requests always renders.
    }
    const messages = await store.listAllMessages({ openOnly: true })
    const tagLookup = await resolveTagLookup(store, messages, options)
    const base = buildLiveRequestsOverview(messages, now(), tagLookup)
    return options?.enrichLiveRequests ? await options.enrichLiveRequests(base, messages) : base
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
          const baseTimeline = buildSessionTimeline(sessionId, messages, now())
          const enrichedTimeline = options?.enrichSessionTimeline
            ? await options.enrichSessionTimeline(baseTimeline, messages)
            : baseTimeline
          sendJson(
            res,
            200,
            enrichedTimeline,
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
