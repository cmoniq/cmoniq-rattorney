import { SERVICE_TOKEN, SESSION, startService, toolText, initScratchRepo, makeRecord } from "./remote-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import {
  execFileSync,
} from "node:child_process"
import { createServer } from "node:http"
import {
  rmSync,
} from "node:fs"
import { BOARD_DOWN_PROCEDURE } from "../src/hooks/git.js"
import {
  ConflictError,
  RECORD_SCHEMA_VERSION,
  RemoteHttpStore,
  RequestContractEngine,
  SchemaVersionError,
  StoreAuthError,
  StoreUnavailableError,
  runPreCommitHook,
  runPrePushHook,
  type JsonRpcResponse,
} from "../src/index.js"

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
