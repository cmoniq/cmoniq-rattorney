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
  readonly pollIntervalMs?: number
  readonly heartbeatIntervalMs?: number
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
  const memoize = (
    reader: () => Promise<readonly { readonly id: string; readonly tags?: readonly string[] }[]>,
  ) => {
    let lastItems: readonly { readonly id: string; readonly tags?: readonly string[] }[] | undefined
    let lastMap: Map<string, readonly string[]> | undefined
    return async (): Promise<ReadonlyMap<string, readonly string[]>> => {
      const items = await reader()
      if (lastMap && lastItems === items) return lastMap
      lastItems = items
      lastMap = toTagMap(items)
      return lastMap
    }
  }
  return {
    readTaskTags: memoize(readTasks),
    readIncidentTags: memoize(readIncidents),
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
  interface SseClient {
    readonly res: ServerResponse
    lastDigest: string | undefined
    closed: boolean
    readonly stop: () => void
  }

  const sseClients = new Set<SseClient>()
  const pollIntervalMs = options?.pollIntervalMs ?? REQUEST_STREAM_POLL_MS
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? REQUEST_STREAM_HEARTBEAT_MS
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let snapshotInFlight: Promise<LiveRequestsResponse> | undefined

  const stopSharedTimers = (): void => {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const readLiveRequestsFresh = async (): Promise<LiveRequestsResponse> => {
    let messages = await store.listAllMessages({ openOnly: true })
    try {
      const expired = await expireIdleNoReplyDefaults({
        store,
        changeRecord: (id, mutate) => mutateMessageRecord(store, id, mutate),
        options: { nowMs: now(), prefetchedRecords: messages },
      })
      if (expired.length > 0) {
        messages = await store.listAllMessages({ openOnly: true })
      }
    } catch {
      // Fail open on lazy expiry so Live Requests always renders.
    }
    const tagLookup = await resolveTagLookup(store, messages, options)
    const base = buildLiveRequestsOverview(messages, now(), tagLookup)
    return options?.enrichLiveRequests ? await options.enrichLiveRequests(base, messages) : base
  }

  const readLiveRequests = (): Promise<LiveRequestsResponse> => {
    if (snapshotInFlight) return snapshotInFlight
    const run = readLiveRequestsFresh().finally(() => {
      if (snapshotInFlight === run) snapshotInFlight = undefined
    })
    snapshotInFlight = run
    return run
  }

  let broadcastInFlight = false
  const broadcastSnapshot = async (): Promise<void> => {
    if (sseClients.size === 0 || broadcastInFlight) return
    broadcastInFlight = true
    try {
      const payload = await readLiveRequests()
      if (sseClients.size === 0) return
      let serializedFrame: string | undefined
      for (const client of [...sseClients]) {
        if (client.closed || client.res.writableEnded) continue
        if (client.lastDigest === payload.digest) continue
        client.lastDigest = payload.digest
        if (serializedFrame === undefined) {
          serializedFrame = `event: requests\ndata: ${JSON.stringify(payload)}\n\n`
        }
        client.res.write(serializedFrame)
      }
    } catch (err) {
      if (sseClients.size === 0) return
      const detail = err instanceof Error ? err.message : String(err)
      const errorFrame = `event: error\ndata: ${JSON.stringify({ error: "store_unavailable", detail })}\n\n`
      for (const client of [...sseClients]) {
        if (client.closed || client.res.writableEnded) continue
        client.res.write(errorFrame)
      }
    } finally {
      broadcastInFlight = false
    }
  }

  const ensureSharedTimers = (): void => {
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void broadcastSnapshot()
      }, pollIntervalMs)
      pollTimer.unref?.()
    }
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        for (const client of [...sseClients]) {
          if (!client.closed && !client.res.writableEnded) client.res.write(": keep-alive\n\n")
        }
      }, heartbeatIntervalMs)
      heartbeatTimer.unref?.()
    }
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

      const client: SseClient = {
        res,
        lastDigest: undefined,
        closed: false,
        stop: () => {
          if (client.closed) return
          client.closed = true
          sseClients.delete(client)
          if (sseClients.size === 0) stopSharedTimers()
          if (!res.writableEnded) res.end()
        },
      }
      sseClients.add(client)
      ensureSharedTimers()
      req.on("close", client.stop)
      res.on("close", client.stop)
      await broadcastSnapshot()
      if (!client.closed && client.lastDigest === undefined) {
        // Another broadcast was already in flight when this client joined; push the current snapshot once it finishes.
        try {
          const payload = await readLiveRequests()
          if (!client.closed && !res.writableEnded && client.lastDigest !== payload.digest) {
            client.lastDigest = payload.digest
            res.write(`event: requests\ndata: ${JSON.stringify(payload)}\n\n`)
          }
        } catch (err) {
          if (!client.closed && !res.writableEnded) {
            const detail = err instanceof Error ? err.message : String(err)
            res.write(`event: error\ndata: ${JSON.stringify({ error: "store_unavailable", detail })}\n\n`)
          }
        }
      }
      return true
    },

    closeAll(): void {
      stopSharedTimers()
      for (const client of [...sseClients]) client.stop()
    },
  }
}
