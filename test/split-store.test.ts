import test, { after, before, describe } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitCommonDir } from "../src/hooks/git.js"
import { bindValidatedApproval, buildOngoingView, CachedRemoteStore, CouchDBStore, gitBuildApprovedTree, MemoryStore, type MessageRecord, RECORD_SCHEMA_VERSION, RemoteHttpStore, REQUEST_ACCEPTED, REQUEST_OPEN, RequestContractEngine, runCli, runPostCommitHook, runPreCommitHook, runPrePushHook, SchemaVersionError, SnapshotCache, SplitStore, SqliteStore, STATE_ACCEPTED, STATE_REPORTED, STATE_WORKING, StoreUnavailableError, type Task, unwrapCachedRemoteStore, WorkEngine } from "../src/index.js"
import { git, incident, ledger, makeSplitClient, memory, message, portOf, REPO, scratchDir, scratchRepo, SERVICE_TOKEN, SESSION, startBoard, task } from "./offline-fixtures.js"
import { randomBytes } from "node:crypto"
import { type CouchdbFixture, startCouchdbFixture } from "./couchdb-fixture.js"
import { createServer } from "node:http"

// --- split-store.test.ts ---
{
/**
 * Proves Bucket B (SRQ-RAT-128, SRQ-RAT-130, SRQ-RAT-132, SRQ-RAT-162):
 * session request contracts, approval tokens, and the commit ledger always live in local
 * SQLite while tasks, incidents, and memories live on the shared board (or its offline cache).
 */

test("SplitStore routes requests, tokens, and ledger locally even when the shared board is completely down", async (t) => {
  const dir = scratchDir(t)
  const repo = scratchRepo(t)
  const local = new SqliteStore({ path: join(dir, "local.db") })
  t.after(() => local.close())
  const deadRemote = new RemoteHttpStore({ url: "http://127.0.0.1:1", token: SERVICE_TOKEN, timeoutMs: 300 })
  const store = new SplitStore({ local, shared: deadRemote })
  const engine = new RequestContractEngine(store)

  // Shared work items fail with StoreUnavailableError when remote is down without cache.
  await assert.rejects(() => store.listTasks(), StoreUnavailableError)

  // Meanwhile the full request-contract + commit-gate + pre-push lifecycle runs 100% locally.
  await engine.recordPrompt({ session: SESSION, prompt: "add split.txt", repo })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add split.txt", "expected-result": "split.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  await engine.recordWrittenPaths(SESSION, ["split.txt"])
  writeFileSync(join(repo, "split.txt"), "local sqlite wins\n", "utf8")
  git(repo, ["add", "split.txt"])
  const validatedTree = gitBuildApprovedTree(repo, ["split.txt"])
  await engine.recordValidation({
    session: SESSION,
    requestId,
    verdict: "completed",
    expectedResult: "split.txt exists",
    evidence: "split.txt staged",
  })
  const bound = await bindValidatedApproval(store, repo, {
    requestId,
    sessionId: SESSION,
    paths: ["split.txt"],
    validatedTree,
  })
  assert.equal(bound.approved, true, bound.reason)

  const pre = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre.exitCode, 0, pre.stderr)
  git(repo, ["commit", "-m", "add split.txt", "--", "split.txt"])
  const post = await runPostCommitHook(store, engine, repo)
  assert.equal(post.exitCode, 0, post.stderr)
  assert.equal(post.conclusion?.requestId, requestId)

  // pre-push succeeds immediately from local SQLite — zero board dependency!
  const headSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const initialSha = git(repo, ["rev-parse", "HEAD~1"]).trim()
  git(repo, ["update-ref", "refs/remotes/origin/main", initialSha])
  const push = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${headSha} refs/heads/main ${initialSha}\n`,
    { RATTORNEY_SESSION_ID: SESSION },
  )
  assert.equal(push.exitCode, 0, push.stderr)
  assert.equal(await local.isCommitApproved(gitCommonDir(repo), headSha), true)
})

test("SplitStore migrates legacy cached snapshot ledgers and pending outbox approvals/requests once into SQLite", async (t) => {
  const dir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())

  const cached = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir: dir,
    sessionId: SESSION,
  })

  // Seed a legacy snapshot_ledger row (from pre-SplitStore snapshot.db).
  const snapshot = new SnapshotCache(cached.layout.snapshotDir)
  snapshot.writeLedger(REPO, [ledger("sha-from-snapshot", "tree-from-snapshot")])
  snapshot.close()

  // Seed legacy shared outbox approvals + requests entries AND a legacy per-checkout outbox entry.
  const sharedApprovalsDir = join(cached.layout.snapshotDir, "outbox", "approvals")
  const sharedRequestsDir = join(cached.layout.snapshotDir, "outbox", "requests")
  const legacyCheckoutDir = join(dir, "checkouts", "deadbeef1234", "outbox", "approvals")
  mkdirSync(sharedApprovalsDir, { recursive: true })
  mkdirSync(sharedRequestsDir, { recursive: true })
  mkdirSync(legacyCheckoutDir, { recursive: true })

  writeFileSync(
    join(sharedApprovalsDir, "shared-approval.json"),
    JSON.stringify({ db: "approvals", state: "pending", latest: ledger("sha-from-shared-outbox") }),
    "utf8",
  )
  writeFileSync(
    join(legacyCheckoutDir, "wt-approval.json"),
    JSON.stringify({ db: "approvals", state: "pending", latest: ledger("sha-from-wt-outbox") }),
    "utf8",
  )
  writeFileSync(
    join(sharedRequestsDir, "shared-req.json"),
    JSON.stringify({ db: "requests", state: "pending", latest: message("msg:legacy:1", "legacy prompt") }),
    "utf8",
  )

  const local = new SqliteStore({ path: join(dir, "migrated.db") })
  t.after(() => local.close())
  const split = new SplitStore({ local, shared: cached })

  // First local query triggers one-time idempotent migration into SQLite.
  assert.equal(await split.isCommitApproved(REPO, "sha-from-snapshot"), true)
  assert.equal(await split.isTreeApproved(REPO, "tree-from-snapshot"), true)
  assert.equal(await split.isCommitApproved(REPO, "sha-from-shared-outbox"), true)
  assert.equal(await split.isCommitApproved(REPO, "sha-from-wt-outbox"), true)
  assert.equal((await split.getMessage("msg:legacy:1"))?.value.prompt, "legacy prompt")

  // Legacy snapshot ledger rows and legacy outbox files are cleaned up after migration.
  assert.equal(cached.snapshot.readAllLegacyLedgers().size, 0)
  assert.equal(existsSync(join(sharedApprovalsDir, "shared-approval.json")), false)
  assert.equal(existsSync(join(legacyCheckoutDir, "wt-approval.json")), false)
  assert.equal(existsSync(join(sharedRequestsDir, "shared-req.json")), false)
})

test("SplitStore routes tasks/incidents/memories through CachedRemoteStore and supports CLI rattorney sync", async (t) => {
  const dir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, dir, clock)
  const cached = unwrapCachedRemoteStore(store)
  assert.ok(cached instanceof CachedRemoteStore)

  await server.close()

  // Local message stays in SQLite (never queued in remote outbox); shared items queue in outbox.
  await store.putMessage(message("msg:local-only:1", "local only"))
  await store.putTask(task("task:split:1"))
  await store.putIncident(incident("inc:split:1"))
  await store.putMemory(memory("mem_2026-12-22_split"))

  assert.equal(store.degraded, true)
  const health = await store.health()
  assert.equal(health.ok, false)
  assert.equal(health.local?.ok, true)
  assert.equal(health.local?.backend, "sqlite")
  assert.equal(health.offline?.pendingWrites, 3, "only tasks, incidents, and memories wait in the remote server outbox")

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  const code = await runCli(["sync"], store)
  assert.equal(code, 0)
  assert.equal(store.degraded, false)
  assert.ok(await board.getTask("task:split:1"))
  assert.ok(await board.getIncident("inc:split:1"))
  assert.ok(await board.getMemory("mem_2026-12-22_split"))
  assert.equal(await board.getMessage("msg:local-only:1"), undefined, "requests never replicate to the remote board")
})
}

describe("couchdb", () => {
const suffix = randomBytes(4).toString("hex")
const requestsDb = `rattorney_test_req_${suffix}`
const approvalsDb = `rattorney_test_app_${suffix}`
// The task and incident databases get their own test names: the cleanup drops them, and the
// production databases must survive a test run.
const tasksDb = `rattorney_test_tasks_${suffix}`
const incidentsDb = `rattorney_test_incidents_${suffix}`
const memoriesDb = `rattorney_test_memories_${suffix}`
const workersDb = `rattorney_test_workers_${suffix}`

/**
 * The database the integration test runs against.
 *
 * The test brings its own container: the workstation's own database was retired with the
 * cutover to the remote server, and a test must never write into a store that carries records.
 * Proves TST-RAT-003 — the system requirements whose proof this suite carries.
 */
let fixture: CouchdbFixture | undefined

before(async () => {
  fixture = await startCouchdbFixture()
})

after(() => {
  fixture?.stop()
})

function makeStore(): CouchDBStore {
  if (!fixture) throw new Error("the CouchDB fixture is not running")
  return new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb,
    approvalsDb,
    tasksDb,
    incidentsDb,
    memoriesDb,
    workersDb,
    timeoutMs: 5000,
  })
}

test("CouchDBStore throws StoreUnavailableError when endpoint is unreachable (D14 foundation)", async () => {
  const down = new CouchDBStore({
    url: "http://127.0.0.1:19999",
    requestsDb: "none_req",
    approvalsDb: "none_app",
    timeoutMs: 500,
  })
  const health = await down.health()
  assert.equal(health.ok, false)
  await assert.rejects(() => down.getApprovalToken("/repo"), StoreUnavailableError)
})

test("CouchDBStore full persistence, MVCC update, Mango lookup, approval ledger, and schema guard", async (t) => {
  if (!fixture) {
    t.skip("docker is not available - the test brings its own CouchDB")
    return
  }
  const store = makeStore()

  t.after(async () => {
    await store.destroyDatabases()
  })

  // Idempotent init + healthy check.
  await store.init()
  await store.init()
  const health = await store.health()
  assert.equal(health.ok, true)

  // Write via one store instance, read/update via a second instance (multi-process parity).
  const engineA = new RequestContractEngine(store)
  const storeB = makeStore()
  const engineB = new RequestContractEngine(storeB)

  const msg = await engineA.recordPrompt({ session: "ses_couch", prompt: "Verify CouchDB store.", repo: "/repo/a" })
  const read = await engineB.recordReading({
    session: "ses_couch",
    facts: "CouchDB is local.",
    mood: [{ target: "store", sentiment: "confident" }],
    requests: [{ "requested-action": "verify store", "expected-result": "docs persist in CouchDB" }],
  })
  assert.equal(read.ok, true)
  const reqId = read.raisedIds![0]

  // Mango $elemMatch lookup finds the message by request id.
  const byReq = await storeB.findMessageByRequestId(reqId)
  assert.equal(byReq?.id, msg.id)

  await engineA.recordWrittenPaths("ses_couch", ["src/store/couchdb.ts"])
  await engineB.recordValidation({
    session: "ses_couch",
    requestId: reqId,
    verdict: "completed",
    expectedResult: "docs persist in CouchDB",
    evidence: "integration test passed",
  })
  const reported = await engineA.recordResponse({ session: "ses_couch", response: "Verified." })
  assert.equal(reported?.state, STATE_REPORTED)

  // Approval token + ledger + commit conclusion bridge.
  await storeAOrBTokenCheck(store, storeB, "/repo/a", reqId)
  const concluded = await engineB.concludeByCommit({ requestId: reqId, sessionId: "ses_couch", commitSha: "deadbeef" })
  assert.equal(concluded, true)
  const reloaded = await store.getMessage(msg.id)
  assert.equal(reloaded?.value.state, STATE_ACCEPTED)

  // Schema version guard refuses a newer schemaVersion document.
  await assert.rejects(
    () =>
      store.putMessage({
        ...reloaded!.value,
        id: "msg:future:ses",
        schemaVersion: RECORD_SCHEMA_VERSION + 1,
      }),
    SchemaVersionError,
  )
})

async function storeAOrBTokenCheck(storeA: CouchDBStore, storeB: CouchDBStore, repo: string, requestId: string) {
  await storeA.putApprovalToken({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "approval-token",
    repo,
    tree: "tree123",
    paths: ["src/store/couchdb.ts"],
    requestId,
    sessionId: "ses_couch",
    createdAt: new Date().toISOString(),
  })
  const tok = await storeB.getApprovalToken(repo)
  assert.equal(tok?.tree, "tree123")
  assert.equal(tok?.requestId, requestId)

  await storeB.deleteApprovalToken(repo)
  assert.equal(await storeA.getApprovalToken(repo), undefined)

  await storeA.recordApprovedCommit({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "commit-ledger",
    repo,
    sha: "deadbeef",
    tree: "tree123",
    requestId,
    sessionId: "ses_couch",
    approvedAt: new Date().toISOString(),
  })
  assert.equal(await storeB.isCommitApproved(repo, "deadbeef"), true)
  assert.equal(await storeB.isCommitApproved(repo, "00000000"), false)
}
})

// --- store-query-narrowing.test.ts ---
{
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
}
