import test from "node:test"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  SplitStore,
  createStoreFromConfig,
  type AttorneyConfig,
} from "../src/index.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { AT, SESSION, SERVICE_TOKEN, portOf, scratchDir, startBoard, task } from "./offline-fixtures.js"

/**
 * The outage of the board is told twice - when it begins and when it ends - however many
 * runs meet it: every client of the machine shares the mark of the outage in the cache.
 * A single slow or failed call does not mark an outage when a follow-up health check succeeds.
 */

interface RecordedOutageEvent {
  readonly kind: "started" | "ended"
  readonly since: string
  readonly operation?: string
  readonly reason?: string
}

/** A client of the board that writes down what it hears of an outage. */
function listeningClient(
  url: string,
  cacheDir: string,
  clock: { value: number },
  heard: RecordedOutageEvent[],
  timeoutMs = 2000,
): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
    outage: {
      started: (since, cause) =>
        heard.push({ kind: "started", since, operation: cause.operation, reason: cause.reason }),
      ended: (since) => heard.push({ kind: "ended", since }),
    },
  })
}

/** Start a programmable stub board HTTP server to inject single-call slowness or 5xx faults. */
async function startFaultServer(
  t: { after: (fn: () => void) => void },
  handler: (op: string, req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string }> {
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    const op = url.startsWith("/store/") ? decodeURIComponent(url.slice("/store/".length)) : ""
    handler(op, req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return { url: `http://127.0.0.1:${address.port}` }
}

/** Collect every archive log line written beneath `dir` (excluding summary files). */
function archiveLines(dir: string): string[] {
  const files: string[] = []
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".log") && !entry.name.endsWith("_csummary.log")) files.push(full)
    }
  }
  walk(dir)
  return files.flatMap((file) => readFileSync(file, "utf8").split("\n"))
}

/** Whether any shared `outage-*` marker file exists directly under `cacheDir`. */
function hasOutageMarker(cacheDir: string): boolean {
  return readdirSync(cacheDir).some((entry) => entry.startsWith("outage-"))
}

test("an outage is told once when it begins and once when it ends, across two clients", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.parse(AT) }
  const heard: RecordedOutageEvent[] = []

  const first = listeningClient(server.url, cacheDir, clock, heard)
  assert.equal((await first.health()).ok, true)
  assert.equal(heard.length, 0, "a board that answers is no outage")

  await server.close()
  const degradedHealth = await first.health()
  assert.equal(degradedHealth.offline?.enabled, true)
  assert.equal(degradedHealth.offline?.degraded, true)
  assert.equal(degradedHealth.offline?.pendingWrites, 0)
  assert.equal(degradedHealth.offline?.parkedConflicts, 0)
  assert.equal(degradedHealth.offline?.cacheDir, cacheDir)
  assert.ok(
    degradedHealth.offline?.snapshotAgeSeconds === undefined ||
      typeof degradedHealth.offline?.snapshotAgeSeconds === "number",
  )
  const second = listeningClient(server.url, cacheDir, clock, heard)
  await second.health()
  assert.equal(heard.length, 1, "the second client meets the outage the first one told")
  assert.equal(heard[0]?.kind, "started")
  assert.equal(heard[0]?.since, AT)
  assert.equal(heard[0]?.operation, "health")
  assert.ok((heard[0]?.reason ?? "").length > 0)

  const back = await startBoard(board, port)
  t.after(() => back.close())
  // The latch keeps a client away from the board for half a minute after the outage.
  clock.value += 31_000
  const recoveredHealth = await second.health()
  assert.equal(recoveredHealth.ok, true)
  assert.equal(recoveredHealth.offline?.enabled, true)
  assert.equal(recoveredHealth.offline?.degraded, false)
  await first.health()
  assert.equal(heard.length, 2)
  assert.deepEqual(heard[1], { kind: "ended", since: AT })
})

test("a single slow call followed by a good health answer marks no outage", async (t) => {
  const cacheDir = scratchDir(t)
  const clock = { value: Date.parse(AT) }
  const heard: RecordedOutageEvent[] = []
  let listCalls = 0
  let healthCalls = 0

  const server = await startFaultServer(t, (op, _req, res) => {
    if (op === "health") {
      healthCalls += 1
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, backend: "memory" }))
      return
    }
    if (op === "listTasks") {
      listCalls += 1
      if (listCalls === 1) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify([{ value: { ...task("task:cached:1"), title: "initial cached task" }, rev: "1-a" }]),
        )
        return
      }
      if (listCalls === 2) {
        // Stall well past the 120 ms client timeout so fetch aborts.
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify([]))
          }
        }, 400)
        timer.unref()
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify([{ value: { ...task("task:cached:1"), title: "fresh board task" }, rev: "2-b" }]),
      )
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "unknown op" } }))
  })

  const client = listeningClient(server.url, cacheDir, clock, heard, 120)
  // Warm the cache while the board answers normally.
  assert.equal((await client.listTasks()).length, 1)

  // Second call times out, but the follow-up health check succeeds.
  const fallback = await client.listTasks()
  assert.equal(fallback.length, 1, "the single slow call still falls back to the cache")
  assert.equal(healthCalls, 1, "the client probed health before deciding whether the board is down")
  assert.equal(client.degraded, false, "a healthy follow-up probe must not latch offline")
  assert.equal(hasOutageMarker(cacheDir), false, "no machine-wide outage marker is written")
  assert.deepEqual(heard, [], "no outage event is emitted")

  // Third call hits the board directly without waiting for any 30 s offline latch.
  const live = await client.listTasks()
  assert.equal(live[0]?.value.title, "fresh board task")
})

test("a single HTTP 503 call or transient health failure followed by a good health answer marks no outage", async (t) => {
  const cacheDir = scratchDir(t)
  const clock = { value: Date.parse(AT) }
  const heard: RecordedOutageEvent[] = []
  let failTasksOnce = true
  let failHealthOnce = true

  const server = await startFaultServer(t, (op, _req, res) => {
    if (op === "listTasks" && failTasksOnce) {
      failTasksOnce = false
      res.writeHead(503, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "temporary overload" } }))
      return
    }
    if (op === "listTasks") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify([]))
      return
    }
    if (op === "health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, backend: "memory" }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const client = listeningClient(server.url, cacheDir, clock, heard)
  assert.deepEqual(await client.listTasks(), [])
  assert.equal(client.degraded, false)
  assert.equal(hasOutageMarker(cacheDir), false)
  assert.deepEqual(heard, [])

  // Also check a single transient health failure followed by a good confirmation health answer.
  const transientHealthServer = await startFaultServer(t, (op, _req, res) => {
    if (op === "health" && failHealthOnce) {
      failHealthOnce = false
      res.writeHead(502, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "bad gateway" } }))
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, backend: "memory" }))
  })
  const healthClient = listeningClient(transientHealthServer.url, cacheDir, clock, heard)
  const health = await healthClient.health()
  assert.equal(health.ok, true)
  assert.equal(healthClient.degraded, false)
  assert.equal(hasOutageMarker(cacheDir), false)
  assert.deepEqual(heard, [])
})

test("a real outage logs both the failing operation and the reason, and tells its end on recovery", async (t) => {
  const cacheDir = scratchDir(t)
  const logDir = scratchDir(t)
  let down = true

  const server = await startFaultServer(t, (op, _req, res) => {
    if (down) {
      res.writeHead(503, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "couchdb overloaded" } }))
      return
    }
    if (op === "health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, backend: "memory" }))
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify([]))
  })

  setLogger(createRattorneyLogger({ dir: logDir, env: {} }))
  t.after(() => closeLogger())

  const cfg: AttorneyConfig = {
    schemaVersion: 1,
    store: {
      backend: "remote",
      url: "http://127.0.0.1:5984",
      remote_url: server.url,
      api_token: SERVICE_TOKEN,
      offline_cache: true,
      cache_dir: cacheDir,
      local_path: join(cacheDir, "local.db"),
      requests_db: "rattorney_requests",
      approvals_db: "rattorney_approvals",
      tasks_db: "rattorney_tasks",
      incidents_db: "rattorney_incidents",
      memories_db: "rattorney_memories",
      timeout_ms: 1000,
    },
    gate: { enabled: true },
    worktree: { guard: "block" },
  } as AttorneyConfig

  const first = createStoreFromConfig(cfg) as SplitStore
  await first.listTasks()
  assert.equal(first.degraded, true, "both listTasks and follow-up health returned 503")
  assert.equal(hasOutageMarker(cacheDir), true)

  // Board recovers; a second client sees the recovery and logs STORE_REACHABLE.
  down = false
  const second = createStoreFromConfig(cfg) as SplitStore
  assert.equal((await second.health()).ok, true)
  assert.equal(hasOutageMarker(cacheDir), false)

  closeLogger()
  const lines = archiveLines(logDir)
  const unreachable = lines.find((line) => line.includes("event=rattorney.store.unreachable"))
  assert.ok(unreachable, `expected rattorney.store.unreachable log line in:\n${lines.join("\n")}`)
  assert.match(unreachable, /operation=listTasks/)
  assert.match(unreachable, /reason=.*HTTP 503.*couchdb overloaded/)
  assert.match(unreachable, /\(listTasks: HTTP 503: couchdb overloaded\)/)

  const reachable = lines.find((line) => line.includes("event=rattorney.store.reachable"))
  assert.ok(reachable, `expected rattorney.store.reachable log line in:\n${lines.join("\n")}`)
})
