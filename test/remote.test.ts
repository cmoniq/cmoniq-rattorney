import { initScratchRepo, makeRecord, SERVICE_TOKEN, SESSION, startService, toolText, waitForListeningUrl } from "./remote-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createServer, request as httpRequest } from "node:http"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { BOARD_DOWN_PROCEDURE } from "../src/hooks/git.js"
import { ConflictError, CouchDBStore, type JsonRpcResponse, MemoryStore, RECORD_SCHEMA_VERSION, RemoteHttpStore, RequestContractEngine, runPreCommitHook, runPrePushHook, SchemaVersionError, SqliteStore, type Store, StoreAuthError, StoreUnavailableError, type Task, type TaskFilter, type TaskStatus, WORK_SCHEMA_VERSION, WorkEngine } from "../src/index.js"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { matchesTask } from "../src/store/offline/filters.js"
import { acceptsGzip } from "../src/adapters/http-answer.js"

// --- remote.test.ts ---
{
test("the service answers the liveness probe and refuses every other call without the token", async (t) => {
  const server = await startService()
  t.after(() => server.close())

  const health = await fetch(`${server.url}/health`)
  assert.equal(health.status, 200)
  const body = (await health.json()) as { ok: boolean; store: { ok: boolean } }
  assert.equal(body.ok, true)
  assert.equal(body.store.ok, true)

  const withoutToken = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
  assert.equal(withoutToken.status, 401)

  const wrongToken = await fetch(`${server.url}/store/health`, {
    method: "POST",
    headers: { Authorization: "Bearer wrong" },
    body: "{}",
  })
  assert.equal(wrongToken.status, 401)

  const detailWithoutToken = await fetch(`${server.url}/health/store`)
  assert.equal(detailWithoutToken.status, 401)

  const withToken = await fetch(`${server.url}/store/health`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE_TOKEN}` },
    body: "{}",
  })
  assert.equal(withToken.status, 200)
  const healthBody = (await withToken.json()) as { ok: boolean; backend: string }
  assert.equal(healthBody.ok, true)
  assert.equal(healthBody.backend, "memory")
})

test("the remote store carries all five databases over HTTP", async (t) => {
  const server = await startService()
  t.after(() => server.close())
  const store = new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN })

  // 1. The request records.
  const record = makeRecord()
  await store.putMessage(record)
  assert.deepEqual((await store.getMessage(record.id))?.value, record)
  assert.equal(await store.getMessage("msg:does-not-exist"), undefined)
  assert.equal((await store.listMessagesBySession(SESSION)).length, 1)
  assert.equal((await store.listAllMessages({ state: "reading" })).length, 1)
  assert.equal((await store.listAllMessages({ state: "working" })).length, 0)
  const found = await store.findMessageByRequestId("2026-11-29T00-00-00-000Z_r1")
  assert.equal(found?.id, record.id)
  assert.equal(await store.findMessageByRequestId("2026-11-29T00-00-00-000Z_r9"), undefined)

  // 2. The approval tokens.
  const approval = {
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "approval-token" as const,
    repo: "/repo",
    tree: "tree-1",
    paths: ["a.txt"],
    pending: false,
    createdAt: "2026-11-29T00:00:00.000Z",
  }
  await store.putApprovalToken(approval)
  assert.equal((await store.getApprovalToken("/repo"))?.tree, "tree-1")
  await store.deleteApprovalToken("/repo")
  assert.equal(await store.getApprovalToken("/repo"), undefined)

  // 3. The commit ledger.
  await store.recordApprovedCommit({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "commit-ledger",
    repo: "/repo",
    sha: "abc1234",
    tree: "tree-1",
    approvedAt: "2026-11-29T00:00:00.000Z",
  })
  assert.equal(await store.isCommitApproved("/repo", "abc1234"), true)
  assert.equal(await store.isCommitApproved("/repo", "other"), false)
  assert.equal(await store.isTreeApproved("/repo", "tree-1"), true)
  assert.equal((await store.listApprovedCommits("/repo")).length, 1)

  // 4. The tasks.
  const task = {
    id: "task:2026-11-29-remote",
    schemaVersion: 1,
    type: "task" as const,
    title: "A task",
    status: "open" as const,
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  }
  await store.putTask(task)
  const stored = await store.getTask(task.id)
  assert.equal(stored?.value.title, "A task")
  assert.ok(stored?.rev, "the task carries the revision that guards the next write")
  await store.putTaskIfMatch({ ...task, title: "A task in progress" }, stored!.rev)
  assert.equal((await store.getTask(task.id))?.value.title, "A task in progress")
  assert.equal((await store.listTasks({ project: "rattorney" })).length, 1)

  // 5. The incidents.
  const incident = {
    id: "inc:2026-11-29-remote",
    schemaVersion: 1,
    type: "incident" as const,
    title: "An incident",
    severity: "medium" as const,
    status: "open" as const,
    project: "rattorney",
    remediationTaskIds: [],
    requestIds: [],
    commits: [],
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  }
  await store.putIncident(incident)
  assert.equal((await store.getIncident(incident.id))?.value.title, "An incident")
  assert.equal((await store.listIncidents({ project: "rattorney" })).length, 1)

  // 6. The memories.
  const memory = {
    id: "mem_2026-11-29_remote",
    schemaVersion: 1,
    type: "memory" as const,
    title: "A memory",
    date: "2026-11-29",
    tags: ["remote"],
    body: "# A memory\n",
    createdAt: "2026-11-29T00:00:00.000Z",
  }
  const written = await store.putMemory(memory)
  assert.equal(written.value.body, "# A memory\n")
  assert.equal((await store.getMemory(memory.id))?.value.title, "A memory")
  assert.equal((await store.listMemories({ tags: ["remote"] })).length, 1)
})

test("the guarded writes of the remote store keep the semantics of the interface", async (t) => {
  const server = await startService()
  t.after(() => server.close())
  const store = new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN })

  const task = {
    id: "task:2026-11-29-guarded",
    schemaVersion: 1,
    type: "task" as const,
    title: "A guarded task",
    status: "open" as const,
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  }
  // A write that expects the task not to exist yet lands once and refuses the second time.
  await store.putTaskIfMatch(task, undefined)
  await assert.rejects(
    () => store.putTaskIfMatch(task, undefined),
    (err: unknown) => err instanceof ConflictError,
  )
  // A write with a stale revision is refused as well.
  const stored = await store.getTask(task.id)
  await store.putTaskIfMatch({ ...task, title: "moved on" }, stored!.rev)
  await assert.rejects(
    () => store.putTaskIfMatch({ ...task, title: "too late" }, stored!.rev),
    (err: unknown) => err instanceof ConflictError,
  )

  // A memory is created once and never overwritten.
  const memory = {
    id: "mem_2026-11-29_guarded",
    schemaVersion: 1,
    type: "memory" as const,
    title: "A guarded memory",
    date: "2026-11-29",
    tags: [],
    body: "the body",
    createdAt: "2026-11-29T00:00:00.000Z",
  }
  await store.putMemory(memory)
  await assert.rejects(
    () => store.putMemory(memory),
    (err: unknown) => err instanceof ConflictError,
  )
})

test("the MCP endpoint answers the tool calls of a remote client", async (t) => {
  const server = await startService()
  t.after(() => server.close())

  const call = async (method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> => {
    const res = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SERVICE_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    })
    assert.equal(res.status, 200)
    return (await res.json()) as JsonRpcResponse
  }

  const list = await call("tools/list")
  const tools = (list.result as { tools: Array<{ name: string }> }).tools
  const toolNames = new Set(tools.map((tool) => tool.name))
  assert.ok(tools.length >= 24 && tools.length <= 26)
  assert.ok(toolNames.has("read_request") && toolNames.has("validate_request") && toolNames.has("create_task"))

  const created = await call("tools/call", {
    name: "create_task",
    arguments: { title: "A remote task", project: "rattorney", verification: ["the check"] },
  })
  const createdTask = JSON.parse(toolText(created)) as { title: string; project: string }
  assert.equal(createdTask.title, "A remote task")
  assert.equal(createdTask.project, "rattorney")

  const listed = await call("tools/call", { name: "list_tasks", arguments: { project: "rattorney" } })
  const tasks = JSON.parse(toolText(listed)) as Array<{ title: string }>
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].title, "A remote task")

  const read = await call("tools/call", {
    name: "read_request",
    arguments: {
      prompt: "Add the remote store",
      requests: [
        {
          title: "Add the remote store",
          "requested-action": "Write src/store/remote.ts",
          "expected-result": "The client carries the store over HTTP",
        },
      ],
    },
  })
  assert.match(toolText(read), /The reading is on record/)
})

test("the remote store maps the answers of the service onto the errors of the interface", async (t) => {
  const server = await startService()
  t.after(() => server.close())
  const store = new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN })

  const memory = {
    id: "mem_2026-11-29_errors",
    schemaVersion: 1,
    type: "memory" as const,
    title: "A memory",
    date: "2026-11-29",
    tags: [],
    body: "the body",
    createdAt: "2026-11-29T00:00:00.000Z",
  }
  await store.putMemory(memory)
  // A second write of the same memory is a conflict.
  await assert.rejects(
    () => store.putMemory(memory),
    (err: unknown) => err instanceof ConflictError,
  )

  // A document of a newer schema is refused as a schema mismatch.
  await assert.rejects(
    () => store.putMemory({ ...memory, id: "mem_2026-11-29_future", schemaVersion: RECORD_SCHEMA_VERSION + 1 }),
    (err: unknown) => err instanceof SchemaVersionError,
  )

  // A rejected token is not an outage - it is a wrong credential.
  const wrongToken = new RemoteHttpStore({ url: server.url, token: "wrong-token" })
  await assert.rejects(
    () => wrongToken.listTasks(),
    (err: unknown) => err instanceof StoreAuthError,
  )

  // A service that cannot be reached is an outage.
  const unreachable = new RemoteHttpStore({ url: "http://127.0.0.1:1", token: SERVICE_TOKEN, timeoutMs: 1000 })
  await assert.rejects(
    () => unreachable.listTasks(),
    (err: unknown) => err instanceof StoreUnavailableError,
  )
})

test("a service that fails is an outage, not a conflict", async (t) => {
  const stub = createServer((_req, res) => {
    res.writeHead(503, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ error: { kind: "unavailable", message: "the database is down" } }))
  })
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()))
  t.after(() => new Promise<void>((resolve) => stub.close(() => resolve())))
  const address = stub.address()
  const port = typeof address === "object" && address !== null ? address.port : 0

  const store = new RemoteHttpStore({ url: `http://127.0.0.1:${port}`, token: SERVICE_TOKEN })
  await assert.rejects(
    () => store.listTasks(),
    (err: unknown) => err instanceof StoreUnavailableError,
  )
})

test("the commit gate refuses loudly when the store cannot be reached", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new RemoteHttpStore({ url: "http://127.0.0.1:1", token: SERVICE_TOKEN, timeoutMs: 1000 })
  const engine = new RequestContractEngine(store)
  // Only an agent's commit fails closed when the store is down: the test names its session.
  const agentEnv = { RATTORNEY_SESSION_ID: "ses_outage" }

  const refused = await runPreCommitHook(store, engine, repo, agentEnv)
  assert.equal(refused.exitCode, 1)
  const stderr = refused.stderr ?? ""
  assert.match(stderr, /fail-closed/)
  assert.match(stderr, /http:\/\/127\.0\.0\.1:1/)
  assert.ok(stderr.includes(BOARD_DOWN_PROCEDURE))
  assert.doesNotMatch(stderr, /WARNING/)

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()
  // The remote side is the null sha: the commit is part of the push, so the gate asks the store.
  const pushRefused = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${head} refs/heads/main 0000000000000000000000000000000000000000\n`,
    agentEnv,
  )
  assert.equal(pushRefused.exitCode, 1)
  const pushStderr = pushRefused.stderr ?? ""
  assert.match(pushStderr, /fail-closed/)
  assert.match(pushStderr, /http:\/\/127\.0\.0\.1:1/)
  assert.ok(pushStderr.includes(BOARD_DOWN_PROCEDURE))
})
}

// --- remote-serve.test.ts ---
{
test("the serve command starts an authenticated service", async (t) => {
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-serve-config-")))
  const child = spawn(process.execPath, [cli, "serve", "--host", "127.0.0.1", "--port", "0"], {
    env: {
      ...process.env,
      RATTORNEY_STORE: "memory",
      RATTORNEY_API_TOKEN: SERVICE_TOKEN,
      RATTORNEY_CONFIG_DIR: configDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  t.after(() => {
    child.kill("SIGTERM")
    rmSync(configDir, { recursive: true, force: true })
  })

  const url = await waitForListeningUrl(child)
  assert.ok(
    url.startsWith("http://127.0.0.1:"),
    `expected --host 127.0.0.1 (argv[1]) to be honored rather than falling back to 0.0.0.0, got ${url}`,
  )

  // The liveness probe is open - a load balancer must not need the token to see the service.
  const health = await fetch(`${url}/health`)
  assert.equal(health.status, 200)
  const healthBody = (await health.json()) as { ok: boolean; service: string; store: { ok: boolean } }
  assert.equal(healthBody.ok, true)
  assert.equal(healthBody.service, "rattorney")
  assert.equal(healthBody.store.ok, true)

  // Everything else needs the bearer token.
  const mcpWithoutToken = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
  assert.equal(mcpWithoutToken.status, 401)
  const storeWithoutToken = await fetch(`${url}/store/listTasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  assert.equal(storeWithoutToken.status, 401)

  // With the token the service answers the MCP tools and the store operations.
  const mcp = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  })
  assert.equal(mcp.status, 200)
  const mcpBody = (await mcp.json()) as { jsonrpc: string; result: { tools: unknown[] } }
  assert.equal(mcpBody.jsonrpc, "2.0")
  assert.ok(mcpBody.result.tools.length > 0)

  const tasks = await fetch(`${url}/store/listTasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_TOKEN}` },
    body: "{}",
  })
  assert.equal(tasks.status, 200)
  assert.ok(Array.isArray(await tasks.json()))
})
}

// --- ready-tasks-and-gzip.test.ts ---
{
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
}
