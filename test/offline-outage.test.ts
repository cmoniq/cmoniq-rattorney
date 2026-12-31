import test, { after, describe } from "node:test"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type AttorneyConfig, CachedRemoteStore, createStoreFromConfig, MemoryStore, RemoteHttpStore, SplitStore } from "../src/index.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { AT, incident, memory, portOf, scratchDir, SERVICE_TOKEN, SESSION, startBoard, task } from "./offline-fixtures.js"
import { tryAcquireSyncLock } from "../src/store/offline/sync-lock.js"
import { tmpdir } from "node:os"
import { pruneEmptyTree } from "../src/store/offline/files.js"
import { listCheckoutKeys, pruneEmptyCheckoutDirs } from "../src/store/offline/paths.js"
import { SnapshotCache, type SnapshotDoc } from "../src/store/offline/snapshot.js"

// --- offline-outage.test.ts ---
{
/**
 * The outage of the remote server is told twice - when it begins and when it ends - however many
 * runs meet it: every client of the machine shares the mark of the outage in the cache.
 * A single slow or failed call does not mark an outage when a follow-up health check succeeds.
 */

interface RecordedOutageEvent {
  readonly kind: "started" | "ended"
  readonly since: string
  readonly operation?: string
  readonly reason?: string
}

/** A client of the remote server that writes down what it hears of an outage. */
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
  // The latch keeps a client away from the remote server for half a minute after the outage.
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
  // Warm the cache while the remote server answers normally.
  assert.equal((await client.listTasks()).length, 1)

  // Second call times out, but the follow-up health check succeeds.
  const fallback = await client.listTasks()
  assert.equal(fallback.length, 1, "the single slow call still falls back to the cache")
  assert.equal(healthCalls, 1, "the client probed health before deciding whether the remote server is down")
  assert.equal(client.degraded, false, "a healthy follow-up probe must not latch offline")
  assert.equal(hasOutageMarker(cacheDir), false, "no machine-wide outage marker is written")
  assert.deepEqual(heard, [], "no outage event is emitted")

  // Third call hits the remote server directly without waiting for any 30 s offline latch.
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
}

// --- offline-shared-autosync.test.ts ---
{
/**
 * Proves TST-RAT-129, TST-RAT-130 — shared workstation outbox across processes, automatic
 * reconnect drain, sync locking, replay-only without bulk pulls, and failure cooldown.
 */

function makeStore(
  url: string,
  cacheDir: string,
  clock: { value: number },
  autoSync = true,
): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
    autoSync,
  })
}

test("2B: shared work-item databases share one workstation outbox across worktrees", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  const store1 = makeStore(server.url, cacheDir, clock, false)
  const store2 = makeStore(server.url, cacheDir, clock, false)
  await server.close()

  await store1.putTask(task("task:shared:1"))
  await store1.putIncident(incident("inc:shared:1"))
  await store1.putMemory(memory("mem_2026-12-04_shared"))

  // Second process/worktree immediately sees the offline task, incident, and memory.
  const tasks = await store2.listTasks()
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0]?.value.id, "task:shared:1")
  assert.equal((await store2.listIncidents()).length, 1)
  assert.equal((await store2.listMemories()).length, 1)

  // Updating the same task in place keeps one outbox file (no duplicate/self-conflict).
  await store2.putTask({ ...task("task:shared:1"), status: "resolved", title: "resolved by wt2" })

  const updated = await store1.getTask("task:shared:1")
  assert.equal(updated?.value.status, "resolved")
  const health = await store1.health()
  assert.equal(health.offline?.pendingWrites, 3)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store2.sync()
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 3)
  assert.equal((await board.getTask("task:shared:1"))?.value.status, "resolved")
})

test("auto-sync drains pending outboxes automatically once the remote server answers again", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock, true)

  await server.close()
  await store.putTask(task("task:auto:1"))
  await store.putIncident(incident("inc:auto:1"))
  assert.equal((await store.health()).offline?.pendingWrites, 2)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  await store.listTasks()
  await store.tryAutoSync()

  assert.ok(await board.getTask("task:auto:1"), "queued task auto-synced to board")
  assert.ok(await board.getIncident("inc:auto:1"), "queued incident auto-synced to board")
  assert.equal((await store.health()).offline?.pendingWrites, 0)
})

test("sync lock prevents concurrent auto-sync from double-replaying while another sync holds it", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock, false)

  await server.close()
  await store.putTask(task("task:locked:1"))

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  const release = tryAcquireSyncLock(store.layout.snapshotDir, () => new Date(clock.value))
  assert.ok(release, "lock acquired")

  const skipped = await store.tryAutoSync()
  assert.equal(skipped, undefined)
  assert.equal(await board.getTask("task:locked:1"), undefined)

  release()
  const synced = await store.tryAutoSync()
  assert.equal(synced?.pending, 0)
  assert.ok(await board.getTask("task:locked:1"))
})

test("auto-sync replays pending writes without bulk multi-db pull and backs off after failures", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  let activeServer: Awaited<ReturnType<typeof startBoard>> | undefined = await startBoard(board)
  t.after(async () => {
    if (activeServer) await activeServer.close()
  })
  const port = portOf(activeServer.url)
  const url = activeServer.url
  const clock = { value: Date.now() }
  const store = makeStore(url, cacheDir, clock, true)

  await activeServer.close()
  activeServer = undefined
  await store.putTask(task("task:replay-only:1"))

  const bulkCalls: string[] = []
  board.listTasks = async () => {
    bulkCalls.push("listTasks")
    throw new Error("bulk listTasks must not run during auto-sync")
  }

  activeServer = await startBoard(board, port)
  clock.value += 60_000

  const report = await store.tryAutoSync()
  assert.equal(report?.pending, 0)
  assert.deepEqual(bulkCalls, [], "tryAutoSync must replay pending writes without bulk snapshot pull")
  assert.ok(await board.getTask("task:replay-only:1"), "queued task still drained to board")

  // Queue another task, then make putTaskIfMatch fail once to verify failure cooldown.
  await activeServer.close()
  activeServer = undefined
  await store.putTask(task("task:cooldown:1"))
  let pushAttempts = 0
  let onSecondPush: (() => void) | undefined
  const secondPushDone = new Promise<void>((resolve) => {
    onSecondPush = resolve
  })
  const origPutTaskIfMatch = board.putTaskIfMatch.bind(board)
  board.putTaskIfMatch = async (doc, rev) => {
    pushAttempts += 1
    if (pushAttempts === 1) throw new Error("transient write timeout")
    const res = await origPutTaskIfMatch(doc, rev)
    onSecondPush?.()
    return res
  }
  activeServer = await startBoard(board, port)
  clock.value += 60_000

  const failed = await store.tryAutoSync()
  assert.equal(failed?.pending, 1)
  assert.equal(pushAttempts, 1)

  const peer = makeStore(url, cacheDir, clock, false)
  clock.value += 5_000
  assert.equal((await peer.health()).ok, true)

  assert.equal((await store.health()).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(pushAttempts, 1, "onBoardAnswered respects cooldown after a failed auto-sync")

  clock.value += 31_000
  assert.equal((await store.health()).ok, true)
  await secondPushDone
  await store.tryAutoSync()
  assert.equal(pushAttempts, 2)
  assert.ok(await board.getTask("task:cooldown:1"))
})
}

describe("offline-snapshot-sqlite", () => {
const tempDirs: string[] = []
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-snapshot-sqlite-"))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

test("SnapshotCache does not create snapshotDir on pure reads when empty", () => {
  const dir = join(scratchDir(), "missing-snapshot")
  const cache = new SnapshotCache(dir)
  assert.equal(cache.readDoc("tasks", "task:1"), undefined)
  assert.equal(cache.readDocs("tasks").size, 0)
  assert.deepEqual(cache.readLedger("repo:1"), [])
  assert.equal(cache.pulledAt("tasks"), undefined)
  assert.equal(existsSync(dir), false)
  cache.close()
})

test("SnapshotCache supports O(1) putDoc, readDoc, removeDoc, clearDocs, and ledger round-trips", () => {
  const dir = scratchDir()
  const cache = new SnapshotCache(dir)
  try {
    cache.putDoc("tasks", "t-1", { id: "t-1", title: "first" }, "1-aaa")
    cache.putDoc("tasks", "t-2", { id: "t-2", title: "second" })

    assert.deepEqual(cache.readDoc("tasks", "t-1"), {
      value: { id: "t-1", title: "first" },
      rev: "1-aaa",
    })
    assert.deepEqual(cache.readDoc("tasks", "t-2"), {
      value: { id: "t-2", title: "second" },
    })
    assert.equal(cache.readDoc("tasks", "missing"), undefined)
    assert.ok(cache.pulledAt("tasks"), "putDoc initializes pulledAt metadata")

    cache.removeDoc("tasks", "t-1")
    assert.equal(cache.readDoc("tasks", "t-1"), undefined)
    assert.equal(cache.readDocs("tasks").size, 1)

    cache.writeLedger("repo:a", [
      {
        commitSha: "abc123",
        repo: "repo:a",
        branch: "main",
        approvedAt: "2026-12-18T00:00:00.000Z",
        requestId: "req-1",
      } as never,
    ])
    assert.equal(cache.readLedger("repo:a").length, 1)
    assert.equal(cache.readLedger("repo:other").length, 0)

    cache.clearDocs("tasks")
    assert.equal(cache.readDocs("tasks").size, 0)
    assert.equal(cache.pulledAt("tasks"), undefined)
  } finally {
    cache.close()
  }
})

test("SnapshotCache.mergeDocs preserves existing revisions when incoming docs omit rev", () => {
  const dir = scratchDir()
  const cache = new SnapshotCache(dir)
  try {
    cache.putDoc("incidents", "inc:1", { id: "inc:1", text: "v1" }, "2-keepme")
    cache.putDoc("incidents", "inc:2", { id: "inc:2", text: "v1" }, "1-old")

    const incoming = new Map<string, SnapshotDoc<{ id: string; text: string }>>([
      ["inc:1", { value: { id: "inc:1", text: "v2" } }],
      ["inc:2", { value: { id: "inc:2", text: "v2" }, rev: "2-new" }],
      ["inc:3", { value: { id: "inc:3", text: "fresh" } }],
    ])
    cache.mergeDocs("incidents", incoming)

    assert.deepEqual(cache.readDoc("incidents", "inc:1"), {
      value: { id: "inc:1", text: "v2" },
      rev: "2-keepme",
    })
    assert.deepEqual(cache.readDoc("incidents", "inc:2"), {
      value: { id: "inc:2", text: "v2" },
      rev: "2-new",
    })
    assert.deepEqual(cache.readDoc("incidents", "inc:3"), {
      value: { id: "inc:3", text: "fresh" },
    })
  } finally {
    cache.close()
  }
})

test("SnapshotCache migrates legacy JSON snapshot files once and deletes them", () => {
  const dir = scratchDir()
  const pulledAt = "2026-12-18T12:00:00.000Z"
  writeFileSync(
    join(dir, "tasks.json"),
    JSON.stringify({
      pulledAt,
      docs: {
        "task:legacy": { value: { id: "task:legacy", title: "migrated" }, rev: "3-rev" },
      },
    }),
    "utf8",
  )
  writeFileSync(
    join(dir, "approvals.json"),
    JSON.stringify({
      pulledAt,
      ledger: {
        "repo:legacy": [{ commitSha: "deadbeef", repo: "repo:legacy" }],
      },
    }),
    "utf8",
  )

  const cache = new SnapshotCache(dir)
  try {
    assert.deepEqual(cache.readDoc("tasks", "task:legacy"), {
      value: { id: "task:legacy", title: "migrated" },
      rev: "3-rev",
    })
    assert.equal(cache.pulledAt("tasks"), pulledAt)
    assert.equal(cache.readLedger("repo:legacy").length, 1)
    assert.equal(existsSync(join(dir, "tasks.json")), false, "legacy tasks.json is deleted after migration")
    assert.equal(existsSync(join(dir, "approvals.json")), false, "legacy approvals.json is deleted after migration")
    assert.equal(existsSync(join(dir, "snapshot.db")), true, "snapshot.db is created")
  } finally {
    cache.close()
  }
})

test("SnapshotCache heals a corrupt snapshot.db instead of crashing", () => {
  const dir = scratchDir()
  writeFileSync(join(dir, "snapshot.db"), "not a valid sqlite database file", "utf8")

  const cache = new SnapshotCache(dir)
  try {
    assert.equal(cache.readDoc("tasks", "task:1"), undefined)
    cache.putDoc("tasks", "task:1", { id: "task:1" }, "1-healed")
    assert.deepEqual(cache.readDoc("tasks", "task:1"), {
      value: { id: "task:1" },
      rev: "1-healed",
    })
  } finally {
    cache.close()
  }
})

test("SnapshotCache shares WAL state cleanly across multiple instances and keeps point ops fast", () => {
  const dir = scratchDir()
  const writer = new SnapshotCache(dir)
  const reader = new SnapshotCache(dir)
  try {
    const bulk = new Map<string, SnapshotDoc<{ id: string; body: string }>>()
    for (let i = 0; i < 1000; i += 1) {
      bulk.set(`task:${i}`, { value: { id: `task:${i}`, body: "x".repeat(512) }, rev: `1-${i}` })
    }
    writer.replaceDocs("tasks", bulk, "2026-12-18T12:00:00.000Z")

    const startedAt = Date.now()
    for (let i = 0; i < 50; i += 1) {
      writer.putDoc("tasks", `task:${i}`, { id: `task:${i}`, body: "updated" }, `2-${i}`)
      const readBack = reader.readDoc<{ id: string; body: string }>("tasks", `task:${i}`)
      assert.equal(readBack?.rev, `2-${i}`)
      assert.equal(readBack?.value.body, "updated")
    }
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 2000, `expected 50 point write+read ops on 1000-doc snapshot to stay fast, took ${elapsedMs}ms`)
  } finally {
    reader.close()
    writer.close()
  }
})

test("pruneEmptyTree and pruneEmptyCheckoutDirs remove nested empty sibling folders while preserving files", () => {
  const cacheRoot = scratchDir()
  const emptyCheckout = join(cacheRoot, "checkouts", "aaaa1111")
  mkdirSync(join(emptyCheckout, "approvals"), { recursive: true })
  mkdirSync(join(emptyCheckout, "pending"), { recursive: true })

  const activeCheckout = join(cacheRoot, "checkouts", "bbbb2222")
  mkdirSync(join(activeCheckout, "approvals"), { recursive: true })
  mkdirSync(join(activeCheckout, "pending"), { recursive: true })
  writeFileSync(join(activeCheckout, "approvals", "token.json"), "{}", "utf8")

  const pruned = pruneEmptyCheckoutDirs(cacheRoot)
  assert.equal(pruned, 1)
  assert.equal(existsSync(emptyCheckout), false, "empty checkout tree with sibling subdirs is pruned")
  assert.equal(existsSync(activeCheckout), true, "checkout with a file is preserved")
  assert.equal(existsSync(join(activeCheckout, "pending")), false, "empty sibling subdir inside active checkout is pruned")
  assert.equal(existsSync(join(activeCheckout, "approvals", "token.json")), true, "file inside active checkout is untouched")
  assert.deepEqual(listCheckoutKeys(cacheRoot), ["bbbb2222"])

  // Once the last file is removed, pruning the checkout dir removes the whole tree.
  rmSync(join(activeCheckout, "approvals", "token.json"))
  assert.equal(pruneEmptyTree(activeCheckout), true)
  assert.deepEqual(listCheckoutKeys(cacheRoot), [])
})
})
