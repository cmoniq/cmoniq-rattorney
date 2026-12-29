import assert from "node:assert/strict"
import test from "node:test"
import {
  deriveShortTaskId,
  MemoryStore,
  startRattorneyHttpServer,
  WorkEngine,
  type RattorneyHttpServer,
  type SuperviseActiveProjectsView,
  type SuperviseIncidentsView,
  type SuperviseOverview,
  type SuperviseTasksView,
  type SuperviseTaskView,
} from "../src/index.js"

/**
 * Proves SRQ-RAT-199 and SRQ-RAT-200 (`t-a0f947`):
 * - `supervise-read` token reads full task fields, incidents, and active projects without any
 *   developer message text.
 * - `supervise-read` is refused with 403 on every write route, `/read/ongoing`, `/health/store`,
 *   `/store/<op>`, and `/mcp`, without leaking any valid token or scope name.
 * - Legacy `readToken` cannot reach `/supervise/*` (403).
 * - Missing, malformed, or unknown tokens receive 401 without leaking any valid token or scope.
 */

const FULL_KEY = "full-service-key-supervise-read-test-01"
const READ_KEY = "legacy-read-key-supervise-read-test-02"
const SUP_READ_KEY = "supervise-read-key-supervise-read-test-03"

const SECRET_PROMPT = "TOP-SECRET-DEVELOPER-PROMPT-TEXT-MUST-NEVER-LEAK"
const SECRET_REQUEST_TEXT = "TOP-SECRET-REQUESTED-ACTION-TEXT-MUST-NEVER-LEAK"
const SECRET_FACTS = "TOP-SECRET-FACTS-TEXT-MUST-NEVER-LEAK"

async function seedStore(): Promise<{
  store: MemoryStore
  openTaskId: string
  claimedTaskId: string
  vetoedTaskId: string
  incidentId: string
}> {
  const store = new MemoryStore()
  const work = new WorkEngine(store)

  const openRes = await work.createTask({
    project: "rattorney",
    title: "Build narrow supervise-read view",
    body: "Detailed markdown body for the supervisor to inspect.",
    tags: ["supervisor", "phase:0"],
    verification: [
      { check: "Every reading route answers with full task body", status: "pending" },
      { check: "Writes and /store/<op> are refused", status: "passed" },
    ],
  })
  assert.equal(openRes.ok, true)
  const openTaskId = openRes.value!.id
  await work.addTaskNote({ taskId: openTaskId, kind: "info", text: "Hand-off note visible to supervisor" })

  const claimedRes = await work.createTask({
    project: "marvin",
    title: "Active claimed task on marvin",
    body: "Body of claimed task.",
    blockedBy: [openTaskId],
    tags: ["supervisor"],
    verification: [{ check: "Passes live test", status: "pending" }],
  })
  assert.equal(claimedRes.ok, true)
  const claimedTaskId = claimedRes.value!.id
  const claimOutcome = await work.claimTask({
    taskId: claimedTaskId,
    sessionId: "ses_active_claim",
    branch: "session/ses_active_claim",
    worktree: "/tmp/wt/ses_active_claim",
    ignoreDependencies: true,
    leaseMs: 60 * 60 * 1000,
  })
  assert.equal(claimOutcome.ok, true)
  await work.updateTask(
    claimedTaskId,
    {
      delivery: {
        next: "verify",
        branch: "session/ses_active_claim",
        worktree: "/tmp/wt/ses_active_claim",
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    },
    { sessionId: "ses_active_claim", attempt: claimOutcome.value!.claim!.attempt },
  )

  const vetoedRes = await work.createTask({
    project: "quotapus",
    title: "Vetoed task",
    body: "Do not touch this.",
  })
  assert.equal(vetoedRes.ok, true)
  const vetoedTaskId = vetoedRes.value!.id
  const storedVetoed = await store.getTask(vetoedTaskId)
  assert.ok(storedVetoed)
  await store.putTask({
    ...storedVetoed.value,
    veto: { at: "2026-12-28T22:00:00.000Z", reason: "Hold until January", by: "simon" },
  })

  const incRes = await work.createIncident({
    project: "board",
    title: "Container missing on board",
    severity: "medium",
    evidence: "Observed during hourly check.",
    tags: ["supervisor"],
  })
  assert.equal(incRes.ok, true)
  const incidentId = incRes.value!.id

  // Seed a developer message with sensitive text referencing project "pigeonhold".
  await store.putMessage({
    id: "msg:2026-12-28T22-00-00-000Z:ses_dev_secret",
    schemaVersion: 2,
    type: "message",
    session: "ses_dev_secret",
    branch: "session/ses_dev_secret",
    prompt: SECRET_PROMPT,
    received: "2026-12-28T22:00:00.000Z",
    stamp: "2026-12-28T22-00-00-000Z",
    updatedAt: "2026-12-28T22:00:00.000Z",
    state: "working",
    message: { facts: SECRET_FACTS },
    requests: [
      {
        id: "2026-12-28T22-00-00-000Z_r1",
        state: "open",
        reading: {
          title: "Secret request title",
          "requested-action": SECRET_REQUEST_TEXT,
          "expected-result": "Secret result",
          requirements: [{ project: "pigeonhold", srqs: ["SRQ-PGH-015"] }],
        },
      },
    ],
  })

  return { store, openTaskId, claimedTaskId, vetoedTaskId, incidentId }
}

async function startServer(
  store: MemoryStore,
  options: { readToken?: string; superviseReadToken?: string } = {},
): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    ...(options.readToken ? { readToken: options.readToken } : {}),
    ...(options.superviseReadToken ? { superviseReadToken: options.superviseReadToken } : {}),
    host: "127.0.0.1",
    port: 0,
    defaultSession: "ses_http_test",
  })
}

async function call(
  server: RattorneyHttpServer,
  path: string,
  options: { key?: string; authHeader?: string; method?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (options.authHeader !== undefined) headers.Authorization = options.authHeader
  else if (options.key) headers.Authorization = `Bearer ${options.key}`
  if (options.body !== undefined) headers["Content-Type"] = "application/json"
  return await fetch(`${server.url}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
}

test("supervise-read reads full tasks, single task by full/short id, incidents, active projects, and overview without message text (SRQ-RAT-200)", async () => {
  const { store, openTaskId, claimedTaskId, vetoedTaskId, incidentId } = await seedStore()
  const server = await startServer(store, { readToken: READ_KEY, superviseReadToken: SUP_READ_KEY })
  try {
    const tasksRes = await call(server, "/supervise/tasks", { key: SUP_READ_KEY })
    assert.equal(tasksRes.status, 200)
    const tasksBody = (await tasksRes.json()) as SuperviseTasksView
    assert.equal(tasksBody.tasks.length, 3)

    const openTask = tasksBody.tasks.find((t) => t.id === openTaskId)
    assert.ok(openTask)
    assert.equal(openTask.shortId, deriveShortTaskId(openTaskId))
    assert.equal(openTask.title, "Build narrow supervise-read view")
    assert.equal(openTask.body, "Detailed markdown body for the supervisor to inspect.")
    assert.deepEqual(openTask.tags, ["supervisor", "phase:0"])
    assert.equal(openTask.verification.length, 2)
    assert.equal(openTask.notes.length, 1)
    assert.equal(openTask.veto, null)

    const claimedTask = tasksBody.tasks.find((t) => t.id === claimedTaskId)
    assert.ok(claimedTask)
    assert.deepEqual(claimedTask.blockedBy, [openTaskId])
    assert.equal(claimedTask.claim?.sessionId, "ses_active_claim")
    assert.equal(claimedTask.delivery?.headSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")

    const vetoedTask = tasksBody.tasks.find((t) => t.id === vetoedTaskId)
    assert.ok(vetoedTask)
    assert.equal(vetoedTask.veto?.reason, "Hold until January")
    assert.equal(vetoedTask.veto?.by, "simon")

    // Filtering by project, tags, status, and ready=1
    const filteredRes = await call(
      server,
      "/supervise/tasks?project=rattorney&status=open&tags=supervisor,phase:0&ready=1",
      { key: SUP_READ_KEY },
    )
    assert.equal(filteredRes.status, 200)
    const filtered = (await filteredRes.json()) as SuperviseTasksView
    assert.deepEqual(
      filtered.tasks.map((t) => t.id),
      [openTaskId],
    )

    // Single task lookup by shortId and full id
    const byShortRes = await call(server, `/supervise/tasks/${deriveShortTaskId(openTaskId)}`, {
      key: SUP_READ_KEY,
    })
    assert.equal(byShortRes.status, 200)
    const byShort = (await byShortRes.json()) as { task: SuperviseTaskView }
    assert.equal(byShort.task.id, openTaskId)
    assert.equal(byShort.task.body, "Detailed markdown body for the supervisor to inspect.")

    const byFullRes = await call(server, `/supervise/tasks/${encodeURIComponent(claimedTaskId)}`, {
      key: SUP_READ_KEY,
    })
    assert.equal(byFullRes.status, 200)

    const missingRes = await call(server, "/supervise/tasks/t-000000", { key: SUP_READ_KEY })
    assert.equal(missingRes.status, 404)

    // Incidents view
    const incRes = await call(server, "/supervise/incidents?project=board&tags=supervisor", {
      key: SUP_READ_KEY,
    })
    assert.equal(incRes.status, 200)
    const incBody = (await incRes.json()) as SuperviseIncidentsView
    assert.equal(incBody.incidents.length, 1)
    assert.equal(incBody.incidents[0].id, incidentId)
    assert.equal(incBody.incidents[0].evidence, "Observed during hourly check.")

    // Active projects view includes both claimed task project ("marvin") and open session project ("pigeonhold")
    const activeRes = await call(server, "/supervise/projects/active", { key: SUP_READ_KEY })
    assert.equal(activeRes.status, 200)
    const activeText = await activeRes.text()
    const activeBody = JSON.parse(activeText) as SuperviseActiveProjectsView
    assert.deepEqual(
      activeBody.projects.map((p) => p.project),
      ["marvin", "pigeonhold"],
    )
    assert.equal(activeBody.projects[0].activeClaims[0].taskId, claimedTaskId)
    assert.equal(activeBody.projects[1].activeSessions[0].session, "ses_dev_secret")
    assert.equal(activeBody.projects[1].activeSessions[0].openRequestCount, 1)

    // Overview combines all three and leaks zero developer message text
    const overviewRes = await call(server, "/supervise/overview", { key: SUP_READ_KEY })
    assert.equal(overviewRes.status, 200)
    const overviewText = await overviewRes.text()
    const overviewBody = JSON.parse(overviewText) as SuperviseOverview
    assert.equal(overviewBody.tasks.length, 3)
    assert.equal(overviewBody.incidents.length, 1)
    assert.equal(overviewBody.activeProjects.length, 2)

    for (const payloadText of [activeText, overviewText, JSON.stringify(tasksBody)]) {
      assert.ok(!payloadText.includes(SECRET_PROMPT), "prompt text must never leak")
      assert.ok(!payloadText.includes(SECRET_REQUEST_TEXT), "requested-action text must never leak")
      assert.ok(!payloadText.includes(SECRET_FACTS), "facts text must never leak")
    }
  } finally {
    await server.close()
  }
})

test("supervise-read is refused with 403 on every write route, /store/<op>, /mcp, /read/ongoing, and /health/store (SRQ-RAT-199)", async () => {
  const { store, openTaskId } = await seedStore()
  const server = await startServer(store, { readToken: READ_KEY, superviseReadToken: SUP_READ_KEY })
  try {
    const disallowed: Array<{ path: string; method?: string; body?: unknown }> = [
      { path: "/supervise/tasks", method: "POST", body: { title: "Create attempt" } },
      { path: `/supervise/tasks/${deriveShortTaskId(openTaskId)}/notes`, method: "POST", body: { text: "Sneaky note" } },
      { path: `/supervise/tasks/${deriveShortTaskId(openTaskId)}`, method: "PATCH", body: { status: "blocked" } },
      { path: `/supervise/tasks/${deriveShortTaskId(openTaskId)}`, method: "DELETE" },
      { path: "/supervise/incidents", method: "POST", body: { title: "Sneaky incident" } },
      { path: "/supervise/unknown", method: "GET" },
      { path: "/read/ongoing", method: "GET" },
      { path: "/health/store", method: "GET" },
      { path: "/mcp", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
      { path: "/store/listTasks", method: "POST", body: {} },
      { path: "/store/putTask", method: "POST", body: {} },
      { path: "/store/listAllMessages", method: "POST", body: {} },
      { path: "/store/putMessage", method: "POST", body: {} },
      { path: "/not-a-route", method: "GET" },
    ]
    for (const req of disallowed) {
      const res = await call(server, req.path, {
        key: SUP_READ_KEY,
        method: req.method,
        body: req.body,
      })
      assert.equal(res.status, 403, `${req.method ?? "GET"} ${req.path} must return 403 for supervise-read`)
      const text = await res.text()
      assert.ok(!text.includes(SUP_READ_KEY), "refusal must not leak supervise-read key")
      assert.ok(!text.includes(FULL_KEY), "refusal must not leak full key")
      assert.ok(!text.includes("supervise-read"), "refusal must not name key scope")
    }

    // Legacy readToken cannot read /supervise/* either
    assert.equal((await call(server, "/supervise/tasks", { key: READ_KEY })).status, 403)
    assert.equal((await call(server, "/supervise/overview", { key: READ_KEY })).status, 403)
    assert.equal((await call(server, "/read/ongoing", { key: READ_KEY })).status, 200)

    // Full key can access /supervise/* read routes too
    assert.equal((await call(server, "/supervise/tasks", { key: FULL_KEY })).status, 200)
    assert.equal((await call(server, "/supervise/projects/active", { key: FULL_KEY })).status, 200)
  } finally {
    await server.close()
  }
})

test("missing, malformed, or unknown tokens receive 401 without naming valid keys or scopes (SRQ-RAT-199)", async () => {
  const { store } = await seedStore()
  const server = await startServer(store, { readToken: READ_KEY, superviseReadToken: SUP_READ_KEY })
  try {
    const cases: Array<{ label: string; authHeader?: string }> = [
      { label: "missing header" },
      { label: "basic auth", authHeader: ["Basic", "dXNlcjpwYXNz"].join(" ") },
      { label: "empty bearer", authHeader: ["Bearer", "   "].join(" ") },
      { label: "unknown key", authHeader: ["Bearer", "wrong-key-value"].join(" ") },
    ]
    const routes = ["/supervise/tasks", "/supervise/incidents", "/supervise/projects/active", "/read/ongoing", "/store/listTasks", "/mcp"]
    for (const c of cases) {
      for (const route of routes) {
        const res = await call(server, route, {
          authHeader: c.authHeader,
          method: route.startsWith("/store/") || route === "/mcp" ? "POST" : "GET",
          body: route.startsWith("/store/") || route === "/mcp" ? {} : undefined,
        })
        assert.equal(res.status, 401, `${c.label} on ${route} must return 401`)
        const text = await res.text()
        assert.ok(!text.includes(FULL_KEY))
        assert.ok(!text.includes(SUP_READ_KEY))
        assert.ok(!text.includes("supervise-read"))
      }
    }

    // Invalid query parameters return 400
    assert.equal((await call(server, "/supervise/tasks?status=bogus", { key: SUP_READ_KEY })).status, 400)
    assert.equal((await call(server, "/supervise/tasks?ready=maybe", { key: SUP_READ_KEY })).status, 400)
    assert.equal((await call(server, "/supervise/incidents?status=bogus", { key: SUP_READ_KEY })).status, 400)

    // Public liveness probe stays 200 without auth
    assert.equal((await call(server, "/health")).status, 200)
  } finally {
    await server.close()
  }
})

test("duplicate tokens across distinct scopes are refused at startup (SRQ-RAT-199)", async () => {
  const store = new MemoryStore()
  await assert.rejects(
    () =>
      startRattorneyHttpServer({
        store,
        token: FULL_KEY,
        superviseReadToken: FULL_KEY,
        host: "127.0.0.1",
        port: 0,
      }),
    /must be distinct/,
  )
  await assert.rejects(
    () =>
      startRattorneyHttpServer({
        store,
        token: FULL_KEY,
        readToken: READ_KEY,
        superviseReadToken: READ_KEY,
        host: "127.0.0.1",
        port: 0,
      }),
    /must be distinct/,
  )
})
