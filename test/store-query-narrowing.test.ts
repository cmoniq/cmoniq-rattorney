import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { join } from "node:path"
import {
  CouchDBStore,
  MemoryStore,
  RECORD_SCHEMA_VERSION,
  RequestContractEngine,
  REQUEST_ACCEPTED,
  REQUEST_OPEN,
  STATE_ACCEPTED,
  STATE_WORKING,
  SqliteStore,
  WorkEngine,
  buildOngoingView,
  type MessageRecord,
  type Task,
} from "../src/index.js"
import { scratchDir } from "./offline-fixtures.js"

interface RecordedCouchCall {
  readonly method: string
  readonly url: string
  readonly body: unknown
}

/** Start a minimal mock CouchDB HTTP server that captures every Mango / _all_docs query. */
async function startMockCouch(
  t: { after: (fn: () => void) => void },
  docsByDb: { requests?: MessageRecord[]; tasks?: Task[] },
): Promise<{ url: string; calls: RecordedCouchCall[] }> {
  const calls: RecordedCouchCall[] = []
  const requests = docsByDb.requests ?? []
  const tasks = docsByDb.tasks ?? []

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
      const url = req.url ?? "/"
      calls.push({ method: req.method ?? "GET", url, body })

      if (url.startsWith("/req/_all_docs")) {
        const parsed = new URL(url, "http://127.0.0.1")
        const start = JSON.parse(parsed.searchParams.get("startkey") ?? '""') as string
        const end = JSON.parse(parsed.searchParams.get("endkey") ?? '"\ufff0"') as string
        const rows = requests
          .filter((d) => d.id >= start && d.id <= end)
          .map((d) => ({ id: d.id, key: d.id, doc: { ...d, _id: d.id, _rev: "1-a" } }))
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ rows }))
        return
      }
      if (url.startsWith("/tasks/_all_docs")) {
        const keys = Array.isArray(body?.keys) ? (body.keys as string[]) : []
        const rows = keys.map((key) => {
          const found = tasks.find((task) => task.id === key)
          return found ? { id: key, key, doc: { ...found, _id: key, _rev: "1-t" } } : { key, error: "not_found" }
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ rows }))
        return
      }
      if (url === "/req/_find") {
        const selector = (body?.selector ?? {}) as Record<string, unknown>
        const filtered = requests.filter((d) => {
          if (selector.session && d.session !== selector.session) return false
          if (selector.requests) {
            return d.requests.some((r) => r.state === REQUEST_OPEN || r.state === "unconfirmed")
          }
          return true
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ docs: filtered.map((d) => ({ ...d, _id: d.id, _rev: "1-a" })) }))
        return
      }
      if (url === "/tasks/_find") {
        const selector = (body?.selector ?? {}) as Record<string, unknown>
        const filtered = tasks.filter((task) => {
          if (selector.status && typeof selector.status === "string" && task.status !== selector.status) return false
          if (selector["claim.sessionId"] && task.claim?.sessionId !== selector["claim.sessionId"]) return false
          return true
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ docs: filtered.map((d) => ({ ...d, _id: d.id, _rev: "1-t" })) }))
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

function makeMessage(id: string, session: string, open: boolean, repo: string, repoCommon: string): MessageRecord {
  const stamp = id.split(":")[1] ?? "2026-12-22T12-00-00-000Z"
  return {
    id,
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    session,
    repo,
    repoCommon,
    received: "2026-12-22T12:00:00.000Z",
    stamp,
    state: open ? STATE_WORKING : STATE_ACCEPTED,
    prompt: open ? "open work" : "done work",
    paths: open ? ["src/shared.ts"] : ["src/own.ts"],
    requests: [
      {
        id: `${stamp}_r1`,
        state: open ? REQUEST_OPEN : REQUEST_ACCEPTED,
        reading: { "requested-action": "edit", "expected-result": "done" },
        ...(open ? {} : { decision: { kind: "accepted", at: "2026-12-22T12:01:00.000Z" } }),
      },
    ],
    updatedAt: "2026-12-22T12:00:00.000Z",
  }
}

function makeTask(id: string, status: Task["status"], claimSession?: string): Task {
  return {
    id,
    schemaVersion: 1,
    type: "task",
    title: id,
    status,
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    ...(claimSession
      ? {
          claim: {
            sessionId: claimSession,
            claimedAt: "2026-12-22T12:00:00.000Z",
            leaseExpiresAt: "2026-12-22T13:00:00.000Z",
            attempt: 1,
          },
        }
      : {}),
    createdAt: "2026-12-22T12:00:00.000Z",
    updatedAt: "2026-12-22T12:00:00.000Z",
  }
}

test("CouchDBStore uses indexed selectors, partial openOnly index, and _all_docs lookups", async (t) => {
  const openMsg = makeMessage("msg:2026-12-22T12-00-00-000Z:ses-a", "ses-a", true, "/repo/wt-a", "/repo/.git")
  const closedMsg = makeMessage("msg:2026-12-22T11-00-00-000Z:ses-b", "ses-b", false, "/repo/wt-b", "/repo/.git")
  const tOpen = makeTask("task:open-1", "open")
  const tOngoing = makeTask("task:ongoing-1", "ongoing", "ses-a")
  const tResolved = makeTask("task:resolved-1", "resolved")

  const mock = await startMockCouch(t, {
    requests: [openMsg, closedMsg],
    tasks: [tOpen, tOngoing, tResolved],
  })
  const store = new CouchDBStore({
    url: mock.url,
    requestsDb: "req",
    tasksDb: "tasks",
    approvalsDb: "app",
    incidentsDb: "inc",
    memoriesDb: "mem",
  })

  // 1. listMessagesBySession includes `stamp: { $gte: "" }` so CouchDB uses idx-session-stamp.
  const bySes = await store.listMessagesBySession("ses-a")
  assert.equal(bySes.length, 1)
  const sesCall = mock.calls.at(-1)!
  assert.equal(sesCall.url, "/req/_find")
  assert.deepEqual((sesCall.body as { selector: unknown }).selector, {
    type: "message",
    session: "ses-a",
    stamp: { $gte: "" },
  })

  // 2. listAllMessages({ openOnly: true, repoCommon }) queries the partial index without full scan.
  const openOnly = await store.listAllMessages({ openOnly: true, repoCommon: "/repo/.git" })
  assert.deepEqual(
    openOnly.map((m) => m.id),
    [openMsg.id],
  )
  const openCall = mock.calls.at(-1)!
  assert.equal(openCall.url, "/req/_find")
  const openSel = (openCall.body as { selector: Record<string, unknown> }).selector
  assert.deepEqual(openSel.stamp, { $gte: "" })
  assert.ok(openSel.requests, "openOnly selector targets the partial open-requests index")
  assert.equal(openSel.repoCommon, undefined, "repoCommon is filtered in memory so idx-open-requests wins")

  // 3. findMessageByRequestId uses _all_docs range lookup for canonical <stamp>_r<n> IDs.
  const callsBeforeReq = mock.calls.length
  const found = await store.findMessageByRequestId("2026-12-22T12-00-00-000Z_r1")
  assert.equal(found?.id, openMsg.id)
  const reqLookupCalls = mock.calls.slice(callsBeforeReq)
  assert.equal(reqLookupCalls.length, 1)
  assert.match(reqLookupCalls[0]!.url, /^\/req\/_all_docs\?include_docs=true&startkey=/)

  // 4. listTasks({ statuses: ["open", "ongoing"] }) issues separate single-status seeks (no $in).
  const callsBeforeStatuses = mock.calls.length
  const activeTasks = await store.listTasks({ statuses: ["open", "ongoing"] })
  assert.deepEqual(
    activeTasks.map((d) => d.value.id).sort(),
    ["task:ongoing-1", "task:open-1"],
  )
  const statusCalls = mock.calls.slice(callsBeforeStatuses)
  assert.equal(statusCalls.length, 2)
  assert.deepEqual(
    statusCalls.map((c) => (c.body as { selector: { status: unknown } }).selector.status).sort(),
    ["ongoing", "open"],
  )

  // 5. listTasks({ ids }) uses POST /_all_docs?include_docs=true instead of _find.
  const callsBeforeIds = mock.calls.length
  const byIds = await store.listTasks({ ids: ["task:open-1", "task:resolved-1"] })
  assert.equal(byIds.length, 2)
  const idCalls = mock.calls.slice(callsBeforeIds)
  assert.equal(idCalls.length, 1)
  assert.equal(idCalls[0]!.url, "/tasks/_all_docs?include_docs=true")

  // 6. listTasks({ claimSession }) queries claim.sessionId directly.
  const callsBeforeClaim = mock.calls.length
  const claimed = await store.listTasks({ claimSession: "ses-a", statuses: ["ongoing", "open", "blocked"] })
  assert.deepEqual(
    claimed.map((d) => d.value.id),
    ["task:ongoing-1"],
  )
  const claimCall = mock.calls[callsBeforeClaim]!
  assert.deepEqual((claimCall.body as { selector: Record<string, unknown> }).selector, {
    type: "task",
    "claim.sessionId": "ses-a",
  })
})

test("openOnly and claimSession filters keep parity across MemoryStore and SqliteStore and power scope/ongoing/claimed views", async (t) => {
  const dir = scratchDir(t)
  const stores = [
    new MemoryStore(),
    new SqliteStore({ path: join(dir, "parity.db") }),
  ]

  for (const store of stores) {
    const openMsg = makeMessage("msg:2026-12-22T12-00-00-000Z:ses-other", "ses-other", true, "/repo/wt-a", "/repo/.git")
    const closedOwn = makeMessage("msg:2026-12-22T11-00-00-000Z:ses-me", "ses-me", false, "/repo/wt-a", "/repo/.git")
    await store.putMessage(openMsg)
    await store.putMessage(closedOwn)
    await store.putTask(makeTask("task:mine", "ongoing", "ses-me"))
    await store.putTask(makeTask("task:other", "open"))

    const engine = new RequestContractEngine(store, new WorkEngine(store))
    // Own accepted paths stay visible to scope check, while other sessions' open requests block.
    const scopeBlocked = await engine.checkScope({
      session: "ses-me",
      repo: "/repo/wt-a",
      repoCommon: "/repo/.git",
      paths: ["src/shared.ts"],
    })
    assert.equal(scopeBlocked.hard.length, 1)
    assert.equal(scopeBlocked.hard[0]?.session, "ses-other")

    const ongoing = await buildOngoingView(store)
    assert.deepEqual(
      ongoing.records.map((r) => r.id),
      [openMsg.id],
    )

    const openViews = await engine.viewOpen()
    assert.equal(openViews.length, 1)
    assert.equal(openViews[0]?.session, "ses-other")

    const mine = await store.listTasks({ claimSession: "ses-me" })
    assert.deepEqual(
      mine.map((d) => d.value.id),
      ["task:mine"],
    )
  }
})
