import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CachedRemoteStore, CouchDBStore, deriveShortTaskId, findOpenRemediationTasks, handleRattorneyMcpRequest, type Incident, type JsonRpcResponse, MemoryStore, type RattorneyMcpDeps, RemoteHttpStore, RequestContractEngine, resolveShortTaskId, resolveTaskId, resolveTaskIds, shortTaskHash, SqliteStore, startRattorneyHttpServer, type Store, type Task, type TaskFilter, WorkEngine } from "../src/index.js"
import { runTaskSubcommand } from "../src/cli/task-subcommands.js"
import { runMaintenanceCommand } from "../src/cli/task-maintenance.js"
import { getLogger } from "../src/logging/logger.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { makeClient, scratchDir, startBoard, task } from "./offline-fixtures.js"

// --- task-query-optimization.test.ts ---
{
interface CouchCall {
  readonly method: string
  readonly url: string
  readonly body: unknown
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    schemaVersion: 1,
    type: "task",
    title: overrides.title ?? `Title of ${id}`,
    status: overrides.status ?? "open",
    project: overrides.project ?? "rattorney",
    ...(overrides.chain ? { chain: overrides.chain } : {}),
    blockedBy: overrides.blockedBy ?? [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: overrides.createdAt ?? "2026-12-22T12:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-22T12:00:00.000Z",
    ...(overrides.closedAt ? { closedAt: overrides.closedAt } : {}),
    ...(overrides.claim ? { claim: overrides.claim } : {}),
  }
}

function spyOnStore(base: MemoryStore): {
  store: Store
  listTaskFilters: Array<TaskFilter | undefined>
} {
  const listTaskFilters: Array<TaskFilter | undefined> = []
  const store = new Proxy(base as Store, {
    get(target, prop, receiver) {
      if (prop === "listTasks") {
        return async (filter?: TaskFilter) => {
          listTaskFilters.push(filter)
          return await target.listTasks(filter)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return { store, listTaskFilters }
}

async function startMockCouch(
  t: { after: (fn: () => void) => void },
  options: { tasks?: Task[]; failFirstInit?: boolean } = {},
): Promise<{ url: string; calls: CouchCall[] }> {
  const calls: CouchCall[] = []
  const tasks = options.tasks ?? []
  let shouldFailInit = options.failFirstInit === true

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
      const url = req.url ?? "/"
      calls.push({ method: req.method ?? "GET", url, body })

      if (shouldFailInit && req.method === "PUT") {
        shouldFailInit = false
        res.writeHead(503, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "unavailable" }))
        return
      }
      if (req.method === "GET" && url === "/tasks/_all_docs") {
        const rows = [
          { id: "_design/mango-idx", key: "_design/mango-idx", value: { rev: "1-d" } },
          ...tasks.map((task) => ({ id: task.id, key: task.id, value: { rev: "1-t" } })),
          { id: "task:deleted-row", key: "task:deleted-row", value: { rev: "2-x", deleted: true } },
        ]
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ rows }))
        return
      }
      if (req.method === "POST" && url.startsWith("/tasks/_all_docs")) {
        const keys = Array.isArray(body?.keys) ? (body.keys as string[]) : []
        const rows = keys.map((key) => {
          const found = tasks.find((task) => task.id === key)
          return found ? { id: key, key, doc: { ...found, _id: key, _rev: "1-t" } } : { key, error: "not_found" }
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ rows }))
        return
      }
      if (req.method === "GET" && url.startsWith("/tasks/")) {
        const id = decodeURIComponent(url.slice("/tasks/".length))
        const found = tasks.find((task) => task.id === id)
        if (!found) {
          res.writeHead(404, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "not_found" }))
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ...found, _id: found.id, _rev: "1-t" }))
        return
      }
      if (req.method === "POST" && url === "/tasks/_find") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ docs: tasks.map((task) => ({ ...task, _id: task.id, _rev: "1-t" })) }))
        return
      }
      if (req.method === "PUT") {
        res.writeHead(201, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  t.after(() => server.close())
  const addr = server.address()
  assert.ok(addr && typeof addr !== "string")
  return { url: `http://127.0.0.1:${addr.port}`, calls }
}

test("CLI task list and MCP list_tasks forward status/statuses into store.listTasks", async (t) => {
  const mem = new MemoryStore()
  await mem.putTask(makeTask("task:open-1", { status: "open" }))
  await mem.putTask(makeTask("task:ongoing-1", { status: "ongoing" }))
  await mem.putTask(makeTask("task:resolved-1", { status: "resolved" }))
  const spy = spyOnStore(mem)
  const engine = new WorkEngine(spy.store)
  /** The filter of the caller: the first query of a command; the next one asks for the ongoing tasks. */
  const callerFilter = () => spy.listTaskFilters.splice(0)[0]

  const printed: string[] = []
  t.mock.method(getLogger(), "cprint", (_level: string, msg: string) => {
    printed.push(msg)
  })

  const rcMulti = await runTaskSubcommand(
    "list",
    { flags: { status: "open,ongoing" }, multi: { status: ["open,ongoing"] }, positional: [] },
    { store: spy.store, engine, session: "ses-test" },
  )
  assert.equal(rcMulti, 0)
  const parsedMulti = JSON.parse(printed.at(-1) ?? "[]") as Array<{ id: string }>
  assert.deepEqual(parsedMulti.map((item) => item.id).sort(), ["task:ongoing-1", "task:open-1"])
  assert.deepEqual(callerFilter()?.statuses, ["open", "ongoing"])

  const rcSingle = await runTaskSubcommand(
    "list",
    { flags: { status: "open" }, multi: { status: ["open"] }, positional: [] },
    { store: spy.store, engine, session: "ses-test" },
  )
  assert.equal(rcSingle, 0)
  assert.equal(callerFilter()?.status, "open")

  const mcpResp = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_tasks", arguments: { status: "open", project: "rattorney" } },
    },
    { store: spy.store, engine: new RequestContractEngine(spy.store), work: engine, defaultSession: "ses-test" },
  )
  assert.ok(mcpResp && !mcpResp.error)
  const mcpFilter = callerFilter()
  assert.equal(mcpFilter?.status, "open")
  assert.equal(mcpFilter?.project, "rattorney")
})

test("task maintenance narrows store.listTasks to unfinished plus resolved maintenance passes", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "rattorney-maint-narrow-"))
  t.after(() => rmSync(ws, { recursive: true, force: true }))
  mkdirSync(join(ws, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(ws, ".reqcoon", "projects", "demo.json"),
    JSON.stringify({ system: { id: "demo", prefix: "DEM", name: "demo", root: "../.." } }),
  )

  const mem = new MemoryStore()
  await mem.putTask(makeTask("task:open-1", { project: "demo", status: "open" }))
  await mem.putTask(
    makeTask("task:maint-done", {
      project: "demo",
      status: "resolved",
      chain: "project-maintenance",
      closedAt: "2026-12-22T10:00:00.000Z",
    }),
  )
  await mem.putTask(makeTask("task:resolved-noise", { project: "demo", status: "resolved" }))
  const spy = spyOnStore(mem)
  const engine = new WorkEngine(spy.store)

  const printed: string[] = []
  t.mock.method(getLogger(), "cprint", (_level: string, msg: string) => {
    printed.push(msg)
  })
  const origCwd = process.cwd()
  process.chdir(ws)
  try {
    assert.equal(await runMaintenanceCommand({}, { engine, store: spy.store }), 0)
  } finally {
    process.chdir(origCwd)
  }

  assert.equal(spy.listTaskFilters.length, 3)
  assert.ok(
    spy.listTaskFilters.some((f) => f?.excludeChains?.includes("audit-plans")),
    `Expected maintenance unfinished query to exclude audit-plans, got ${JSON.stringify(spy.listTaskFilters)}`,
  )
  assert.ok(
    spy.listTaskFilters.some((f) => f?.claimedOnly === true),
    `Expected maintenance query to fetch claimed tasks via claimedOnly, got ${JSON.stringify(spy.listTaskFilters)}`,
  )
  for (const filter of spy.listTaskFilters) {
    assert.ok(
      filter && (filter.statuses !== undefined || filter.status !== undefined || filter.chain !== undefined),
      `Expected narrowed TaskFilter in task maintenance, got ${JSON.stringify(filter)}`,
    )
  }
  const plan = JSON.parse(printed.at(-1) ?? "{}") as { projects: Array<{ project: string; lastPassAt?: string }> }
  assert.equal(plan.projects[0]?.lastPassAt, "2026-12-22T10:00:00.000Z")
})

test("CouchDBStore ensures project/chain/status indexes and memoizes init()", async (t) => {
  const mock = await startMockCouch(t, { failFirstInit: true })
  const store = new CouchDBStore({
    url: mock.url,
    requestsDb: "req",
    tasksDb: "tasks",
    approvalsDb: "app",
    incidentsDb: "inc",
    memoriesDb: "mem",
  })

  await assert.rejects(() => store.init())
  await store.init()

  const taskIndexes = mock.calls
    .filter((c) => c.method === "POST" && c.url === "/tasks/_index")
    .map((c) => {
      const b = c.body as { name: string; index: { fields: string[] } }
      return `${b.name}:${b.index.fields.join(",")}`
    })
  assert.ok(taskIndexes.includes("idx-project:type,project"))
  assert.ok(taskIndexes.includes("idx-project-status:type,project,status"))
  assert.ok(taskIndexes.includes("idx-chain:type,chain"))
  assert.ok(taskIndexes.includes("idx-chain-status:type,chain,status"))

  const countAfterInit = mock.calls.length
  await Promise.all([store.init(), store.init()])
  assert.equal(mock.calls.length, countAfterInit)
})

test("CouchDBStore.listTaskIds uses key-only _all_docs and avoids _find for short-ID lookups", async (t) => {
  const t1 = makeTask("task:alpha-one", { title: "Alpha task", status: "open" })
  const t2 = makeTask("task:beta-two", { title: "Beta task", status: "resolved" })
  // Pick a third task sharing the first hex char of t1 so we can also test ambiguity without _find.
  const firstHex = deriveShortTaskId(t1.id).slice(2, 3)
  let collideId = "task:collide-0"
  for (let i = 0; i < 100; i += 1) {
    const candidate = `task:collide-${i}`
    if (deriveShortTaskId(candidate).slice(2, 3) === firstHex) {
      collideId = candidate
      break
    }
  }
  const t3 = makeTask(collideId, { title: "Colliding task", status: "open" })
  const mock = await startMockCouch(t, { tasks: [t1, t2, t3] })
  const store = new CouchDBStore({
    url: mock.url,
    requestsDb: "req",
    tasksDb: "tasks",
    approvalsDb: "app",
    incidentsDb: "inc",
    memoriesDb: "mem",
  })

  assert.deepEqual(await store.listTaskIds(), [t1.id, t2.id, t3.id])
  assert.equal(mock.calls.filter((c) => c.url.includes("_find")).length, 0)

  const short1 = deriveShortTaskId(t1.id)
  assert.deepEqual(await resolveTaskIds(store, [short1]), [t1.id])
  assert.equal(mock.calls.filter((c) => c.url.includes("_find")).length, 0)

  // Ambiguous prefix loads ONLY the matching ids via POST /tasks/_all_docs, never _find.
  await assert.rejects(
    () => resolveTaskIds(store, [`t-${firstHex}`]),
    (err: Error) => err.message.includes("Alpha task") && err.message.includes("Colliding task"),
  )
  assert.equal(mock.calls.filter((c) => c.url.includes("_find")).length, 0)

  // Unknown short id fetches ONLY the single nearest task via GET /tasks/<id>, never _find.
  await assert.rejects(
    () => resolveTaskIds(store, ["t-ffffff"]),
    (err: Error) => err.message.includes("The nearest is") && err.message.includes("task"),
  )
  assert.equal(mock.calls.filter((c) => c.url.includes("_find")).length, 0)

  const incident: Incident = {
    id: "inc:test",
    schemaVersion: 1,
    type: "incident",
    title: "Test incident",
    severity: "high",
    status: "resolved",
    project: "rattorney",
    evidence: "e",
    remediationTaskIds: [short1],
    requestIds: [],
    commits: [],
    createdAt: "2026-12-22T12:00:00.000Z",
    updatedAt: "2026-12-22T12:00:00.000Z",
  }
  const warnings = await findOpenRemediationTasks(store, incident)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0]?.id, t1.id)
  assert.equal(mock.calls.filter((c) => c.url.includes("_find")).length, 0)
})

test("SqliteStore, RemoteHttpStore (plus 404 fallback), and CachedRemoteStore support listTaskIds", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-ids-stores-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const sqlite = new SqliteStore({ path: join(dir, "local.sqlite") })
  await sqlite.init()
  await sqlite.putTask(makeTask("task:sql-1"))
  await sqlite.putTask(makeTask("task:sql-2"))
  assert.deepEqual((await sqlite.listTaskIds()).sort(), ["task:sql-1", "task:sql-2"])

  const srv = await startRattorneyHttpServer({ store: sqlite, token: "tok", host: "127.0.0.1", port: 0 })
  t.after(() => srv.close())
  const remote = new RemoteHttpStore({ url: srv.url, token: "tok" })
  assert.deepEqual((await remote.listTaskIds()).sort(), ["task:sql-1", "task:sql-2"])

  const cached = new CachedRemoteStore({ remote, cacheDir: join(dir, "cache"), sessionId: "ses-1" })
  await cached.init()
  assert.deepEqual((await cached.listTaskIds()).sort(), ["task:sql-1", "task:sql-2"])

  const legacyServer = createServer((req, res) => {
    if (req.url === "/store/listTaskIds") {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { kind: "unknown_op", message: "unknown op" } }))
      return
    }
    if (req.url === "/store/listTasks") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify([{ value: makeTask("task:legacy-1"), rev: "1-a" }]))
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end("null")
  })
  await new Promise<void>((resolve) => legacyServer.listen(0, "127.0.0.1", () => resolve()))
  t.after(() => legacyServer.close())
  const addr = legacyServer.address()
  assert.ok(addr && typeof addr !== "string")
  const legacyRemote = new RemoteHttpStore({ url: `http://127.0.0.1:${addr.port}`, token: "tok" })
  assert.deepEqual(await legacyRemote.listTaskIds(), ["task:legacy-1"])
})
}

// --- task-short-id.test.ts ---
{
/**
 * The short id of a task and the commands that accept it.
 *
 * Proves SRQ-RAT-138 — the row that says what rattorney does when a short id names more
 * than one task.
 */

/** The first characters two task ids share in their hash - the prefix that names both. */
function findAmbiguousPrefix(ids: string[]): { prefix: string; ids: string[] } {
  const hashes = ids.map((id) => shortTaskHash(id))
  for (let length = 1; length <= 6; length += 1) {
    const groups = new Map<string, string[]>()
    hashes.forEach((hash, index) => {
      const key = hash.slice(0, length)
      groups.set(key, [...(groups.get(key) ?? []), ids[index]])
    })
    for (const [key, group] of groups) {
      if (group.length > 1) return { prefix: `t-${key}`, ids: group }
    }
  }
  throw new Error("no prefix names two of the tasks")
}

async function fill(store: MemoryStore, ids: string[]): Promise<void> {
  const engine = new WorkEngine(store)
  for (const id of ids) {
    await engine.createTask({ id, title: `The task ${id}`, project: "rattorney" })
  }
}

test("the short id of a task is derived from its full id", () => {
  assert.equal(deriveShortTaskId("task:2026-11-27-antigravity-phase-2"), "t-d91661")
  assert.equal(deriveShortTaskId("task:2026-12-05-short-id"), "t-3f769c")
})

test("every task is shown with its short id", async () => {
  const store = new MemoryStore()
  await fill(store, ["task:2026-12-05-short-id"])

  const list = await runCliCapture(["task", "list"], store)
  assert.equal(list.code, 0)
  assert.equal(parseMarkedJson(list.out)[0].shortId, "t-3f769c")

  const ready = await runCliCapture(["task", "ready"], store)
  assert.equal(ready.code, 0)
  assert.equal(parseMarkedJson(ready.out)[0].shortId, "t-3f769c")

  const create = await runCliCapture(
    ["task", "create", "--project", "rattorney", "--title", "Another task"],
    store,
  )
  assert.equal(create.code, 0)
  assert.match(parseMarkedJson(create.out).shortId, /^t-[0-9a-f]{6}$/)

  const show = await runCliCapture(["task", "show", "task:2026-12-05-short-id"], store)
  assert.equal(show.code, 0)
  assert.equal(parseMarkedJson(show.out).shortId, "t-3f769c")
})

test("a task can be named by its short id and by a longer prefix of it", async () => {
  const store = new MemoryStore()
  await fill(store, ["task:2026-12-05-short-id"])
  const longer = `t-${shortTaskHash("task:2026-12-05-short-id").slice(0, 7)}`

  const byShort = await runCliCapture(["task", "show", "t-3f769c"], store)
  assert.equal(byShort.code, 0)
  assert.equal(parseMarkedJson(byShort.out).id, "task:2026-12-05-short-id")

  const byLonger = await runCliCapture(["task", "show", longer], store)
  assert.equal(byLonger.code, 0)
  assert.equal(parseMarkedJson(byLonger.out).id, "task:2026-12-05-short-id")

  const claim = await runCliCapture(["task", "claim", "t-3f769c", "--session", "ses_test"], store)
  assert.equal(claim.code, 0)
  assert.equal(parseMarkedJson(claim.out).id, "task:2026-12-05-short-id")
})

test("a short id that names more than one task is refused and names the tasks", async () => {
  const store = new MemoryStore()
  const ids = Array.from({ length: 24 }, (_, index) => `task:2026-12-05-ambiguous-${index}`)
  await fill(store, ids)
  const ambiguous = findAmbiguousPrefix(ids)

  const show = await runCliCapture(["task", "show", ambiguous.prefix], store)
  assert.equal(show.code, 1)
  assert.match(show.err, /names \d+ tasks/)
  for (const id of ambiguous.ids) assert.match(show.err, new RegExp(id.replace(/[:]/g, ":")))
  assert.match(show.err, /A longer prefix of the short id names one of them/)
})

test("a short id that names no task is refused with the nearest task", async () => {
  const store = new MemoryStore()
  await fill(store, ["task:2026-12-05-short-id"])

  const show = await runCliCapture(["task", "show", "t-ffffff"], store)
  assert.equal(show.code, 1)
  assert.match(show.err, /No task has the short id t-ffffff/)
  assert.match(show.err, /The nearest is t-[0-9a-f]{6} \(task:2026-12-05-short-id\)/)
})

test("the resolution of a short id names the task it belongs to", () => {
  const tasks = [
    { id: "task:2026-12-05-short-id", title: "A" },
    { id: "task:2026-12-05-other", title: "B" },
  ] as never[]
  const resolution = resolveShortTaskId(tasks, "t-3f769c")
  assert.equal(resolution.ok, true)
  assert.equal(resolution.id, "task:2026-12-05-short-id")
})

test("the MCP server names a task by its short id and refuses an ambiguous one", async () => {
  const store = new MemoryStore()
  const ids = [
    ...Array.from({ length: 24 }, (_, index) => `task:2026-12-05-ambiguous-${index}`),
    "task:2026-12-05-short-id",
  ]
  await fill(store, ids)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_test",
    warn: () => {},
  }
  const call = async (id: string): Promise<JsonRpcResponse> => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { id } } },
      deps,
    )
    assert.ok(res, "the server answered")
    return res
  }

  const found = await call("t-3f769c")
  const text = (found.result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ""
  assert.match(text, /2026-12-05-short-id/)
  assert.match(text, /"shortId": "t-3f769c"/)

  const ambiguous = findAmbiguousPrefix(ids)
  const refused = await call(ambiguous.prefix)
  assert.ok(refused.error, "the call is refused")
  assert.equal(refused.error?.code, -32602)
  assert.match(refused.error?.message ?? "", /names \d+ tasks/)
})

test("the offline cache resolves a short id like the remote server does", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })
  await store.putTask(task("task:offline:short-id"))
  await server.close()

  const engine = new WorkEngine(store)
  const resolved = await resolveTaskId(store, deriveShortTaskId("task:offline:short-id"))
  assert.equal(resolved, "task:offline:short-id")
  const found = await engine.getTask(resolved)
  assert.equal(found?.id, "task:offline:short-id")
})
}
