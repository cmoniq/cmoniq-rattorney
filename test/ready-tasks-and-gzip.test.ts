import test from "node:test"
import assert from "node:assert/strict"
import { createServer, request as httpRequest } from "node:http"
import { gunzipSync } from "node:zlib"
import {
  CouchDBStore,
  MemoryStore,
  RemoteHttpStore,
  SqliteStore,
  WorkEngine,
  WORK_SCHEMA_VERSION,
  type Store,
  type Task,
  type TaskFilter,
  type TaskStatus,
} from "../src/index.js"
import { matchesTask } from "../src/store/offline/filters.js"
import { acceptsGzip } from "../src/adapters/http-answer.js"
import { SERVICE_TOKEN, startService } from "./remote-helpers.js"

function makeTask(id: string, status: TaskStatus, overrides: Partial<Task> = {}): Task {
  return {
    id,
    schemaVersion: WORK_SCHEMA_VERSION,
    type: "task",
    title: `Task ${id}`,
    body: overrides.body ?? "Body text",
    status,
    project: overrides.project ?? "rattorney",
    chain: overrides.chain,
    blockedBy: overrides.blockedBy ?? [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    createdAt: overrides.createdAt ?? "2026-12-21T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-21T10:00:00.000Z",
  }
}

function rawHttpPost(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        )
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

test("TaskFilter statuses and ids work identically across MemoryStore, SqliteStore, and matchesTask", async (t) => {
  const memory = new MemoryStore()
  const sqlite = new SqliteStore({ path: ":memory:" })
  t.after(() => sqlite.close())

  const tasks = [
    makeTask("task:open", "open", { project: "p1", createdAt: "2026-12-21T10:00:01.000Z" }),
    makeTask("task:ongoing", "ongoing", { project: "p1", createdAt: "2026-12-21T10:00:02.000Z" }),
    makeTask("task:blocked", "blocked", { project: "p1", createdAt: "2026-12-21T10:00:03.000Z" }),
    makeTask("task:resolved", "resolved", { project: "p1", createdAt: "2026-12-21T10:00:04.000Z" }),
    makeTask("task:declined", "declined", { project: "p2", createdAt: "2026-12-21T10:00:05.000Z" }),
  ]

  for (const task of tasks) {
    await memory.putTask(task)
    await sqlite.putTask(task)
  }

  const cases: Array<{ name: string; filter: TaskFilter; expected: string[] }> = [
    { name: "statuses subset", filter: { statuses: ["open", "ongoing"] }, expected: ["task:open", "task:ongoing"] },
    { name: "empty statuses matches nothing", filter: { statuses: [] }, expected: [] },
    { name: "ids subset", filter: { ids: ["task:resolved", "task:open"] }, expected: ["task:open", "task:resolved"] },
    { name: "empty ids matches nothing", filter: { ids: [] }, expected: [] },
    { name: "status intersected with statuses (match)", filter: { status: "open", statuses: ["open", "ongoing"] }, expected: ["task:open"] },
    { name: "status intersected with statuses (disjoint)", filter: { status: "resolved", statuses: ["open", "ongoing"] }, expected: [] },
  ]

  for (const c of cases) {
    const memIds = (await memory.listTasks(c.filter)).map((d) => d.value.id)
    const sqlIds = (await sqlite.listTasks(c.filter)).map((d) => d.value.id)
    const cacheIds = tasks.filter((task) => matchesTask(task, c.filter)).map((task) => task.id)
    assert.deepEqual(memIds, c.expected, `MemoryStore: ${c.name}`)
    assert.deepEqual(sqlIds, c.expected, `SqliteStore: ${c.name}`)
    assert.deepEqual(cacheIds, c.expected, `matchesTask: ${c.name}`)
  }
})

test("CouchDBStore splits statuses into indexed single-status queries, fetches ids via _all_docs, and short-circuits empty lists", async (t) => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const stub = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
      calls.push({ url: req.url ?? "", body: parsed })
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(req.url?.includes("_all_docs") ? { rows: [] } : { docs: [] }))
    })
  })
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve))
  t.after(() => stub.close())
  const address = stub.address()
  assert.ok(address && typeof address !== "string")

  const store = new CouchDBStore({ url: `http://127.0.0.1:${address.port}` })
  await store.listTasks({ project: "p1", statuses: ["open", "ongoing"] })
  await store.listTasks({ ids: ["task:a", "task:b"] })
  assert.deepEqual(await store.listTasks({ statuses: [] }), [])
  assert.deepEqual(await store.listTasks({ ids: [] }), [])
  assert.deepEqual(await store.listTasks({ status: "resolved", statuses: ["open", "ongoing"] }), [])

  assert.equal(calls.length, 3)
  const findSelectors = calls
    .filter((call) => call.url.endsWith("/_find"))
    .map((call) => call.body.selector as Record<string, unknown>)
    .sort((a, b) => String(a.status).localeCompare(String(b.status)))
  assert.deepEqual(findSelectors, [
    { type: "task", project: "p1", status: "ongoing" },
    { type: "task", project: "p1", status: "open" },
  ])
  const allDocsCalls = calls.filter((call) => call.url.includes("/_all_docs?include_docs=true"))
  assert.equal(allDocsCalls.length, 1)
  assert.deepEqual(allDocsCalls[0]?.body, { keys: ["task:a", "task:b"] })
})

test("WorkEngine.listReadyTasks filters to active candidates and fetches only missing blockedBy IDs", async () => {
  const inner = new MemoryStore()
  const calls: Array<TaskFilter | undefined> = []
  const spyStore: Store = new Proxy(inner, {
    get(target, prop) {
      if (prop === "listTasks") {
        return (filter?: TaskFilter) => {
          calls.push(filter)
          return target.listTasks(filter)
        }
      }
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })

  await inner.putTask(makeTask("task:dep-resolved", "resolved", { createdAt: "2026-12-21T09:00:00.000Z" }))
  await inner.putTask(makeTask("task:dep-blocked", "blocked", { createdAt: "2026-12-21T09:01:00.000Z" }))
  await inner.putTask(makeTask("task:old-declined", "declined", { createdAt: "2026-12-21T09:02:00.000Z" }))
  await inner.putTask(
    makeTask("task:ready-free", "open", { createdAt: "2026-12-21T10:00:00.000Z" }),
  )
  await inner.putTask(
    makeTask("task:ready-unblocked", "open", {
      blockedBy: ["task:dep-resolved"],
      createdAt: "2026-12-21T10:01:00.000Z",
    }),
  )
  await inner.putTask(
    makeTask("task:waiting-on-dep", "open", {
      blockedBy: ["task:dep-blocked"],
      createdAt: "2026-12-21T10:02:00.000Z",
    }),
  )

  const engine = new WorkEngine(spyStore)
  const ready = await engine.listReadyTasks()
  assert.deepEqual(
    ready.map((task) => task.id),
    ["task:ready-free", "task:ready-unblocked"],
  )
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { statuses: ["open", "ongoing"] })
  assert.deepEqual(new Set(calls[1]?.ids), new Set(["task:dep-resolved", "task:dep-blocked"]))

  // When no candidate has blockedBy, no second store call is made.
  calls.length = 0
  const soloStore = new MemoryStore()
  await soloStore.putTask(makeTask("task:solo", "open"))
  const soloSpy: Store = new Proxy(soloStore, {
    get(target, prop) {
      if (prop === "listTasks") {
        return (filter?: TaskFilter) => {
          calls.push(filter)
          return target.listTasks(filter)
        }
      }
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
  const soloReady = await new WorkEngine(soloSpy).listReadyTasks()
  assert.deepEqual(soloReady.map((t) => t.id), ["task:solo"])
  assert.equal(calls.length, 1)
})

test("HTTP server gzip-compresses large JSON answers when accepted and RemoteHttpStore reads them", async (t) => {
  const store = new MemoryStore()
  const largeBody = "repeated task details for compression verification ".repeat(200)
  for (let i = 0; i < 6; i++) {
    await store.putTask(makeTask(`task:large-${i}`, "open", { body: largeBody }))
  }

  const service = await startService(store)
  t.after(() => service.close())

  // Large response with Accept-Encoding: gzip is compressed.
  const compressed = await rawHttpPost(
    `${service.url}/store/listTasks`,
    { Authorization: `Bearer ${SERVICE_TOKEN}`, "Accept-Encoding": "gzip, deflate" },
    JSON.stringify({ filter: {} }),
  )
  assert.equal(compressed.status, 200)
  assert.equal(compressed.headers["content-encoding"], "gzip")
  assert.equal(compressed.headers["vary"], "Accept-Encoding")
  const inflated = JSON.parse(gunzipSync(compressed.body).toString("utf8")) as Array<{ value: Task }>
  assert.equal(inflated.length, 6)

  // Same large response without gzip (or with q=0) stays plain JSON and larger on the wire.
  const plain = await rawHttpPost(
    `${service.url}/store/listTasks`,
    { Authorization: `Bearer ${SERVICE_TOKEN}`, "Accept-Encoding": "gzip;q=0, identity" },
    JSON.stringify({ filter: {} }),
  )
  assert.equal(plain.status, 200)
  assert.equal(plain.headers["content-encoding"], undefined)
  assert.ok(compressed.body.length < plain.body.length / 5, "gzip should shrink repetitive JSON dramatically")

  // Small response stays uncompressed even when gzip is accepted.
  const small = await rawHttpPost(
    `${service.url}/store/listTasks`,
    { Authorization: `Bearer ${SERVICE_TOKEN}`, "Accept-Encoding": "gzip" },
    JSON.stringify({ filter: { ids: ["task:missing"] } }),
  )
  assert.equal(small.status, 200)
  assert.equal(small.headers["content-encoding"], undefined)
  assert.deepEqual(JSON.parse(small.body.toString("utf8")), [])

  // RemoteHttpStore transparently consumes gzip-compressed answers via fetch().
  const remote = new RemoteHttpStore({ url: service.url, token: SERVICE_TOKEN })
  const listed = await remote.listTasks({ statuses: ["open"] })
  assert.equal(listed.length, 6)
  assert.equal(listed[0]?.value.body, largeBody)

  // Direct check on acceptsGzip header parsing.
  assert.equal(acceptsGzip({ headers: { "accept-encoding": "br, gzip" } } as never), true)
  assert.equal(acceptsGzip({ headers: { "accept-encoding": "gzip;q=0" } } as never), false)
  assert.equal(acceptsGzip({ headers: {} } as never), false)
})
