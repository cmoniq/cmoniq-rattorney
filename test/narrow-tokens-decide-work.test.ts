import assert from "node:assert/strict"
import test from "node:test"
import {
  deriveShortTaskId,
  MemoryStore,
  startRattorneyHttpServer,
  WorkEngine,
  type RattorneyHttpServer,
  type SuperviseTaskView,
  type TaskNote,
} from "../src/index.js"

/**
 * Proves SRQ-RAT-199, SRQ-RAT-202, and SRQ-RAT-203 (`t-020917`):
 * - `decide` reads one named task (with optional decision-arrival lookup), runs batch staleness
 *   checks across multiple named tasks in one request, and applies approved decisions idempotently
 *   once to status (`backlog`/`open`/`blocked`/`dropped`/`declined`), tags, isolated batch mark,
 *   body, or verification checks while refusing `ongoing`/`resolved`, `claim`, `requestIds`,
 *   `delivery`, `veto`, vetoed batch marks, and any second task.
 * - `work` tokens are minted ONLY by the full service token for an active claim, authorize only
 *   reading the bound task, updating verification checks (accepting explicit full commit SHA
 *   revisions without a local git checkout), advancing focus steps, and appending non-decision
 *   notes, refuse every disallowed action/task/route with 403, and become immediately invalid
 *   (401) upon release, expiry, re-claim superseding attempt, or close.
 * - Missing, malformed, or unknown tokens receive 401 across all narrow routes without leaking
 *   tokens or scope names.
 */

const FULL_KEY = "full-key-decide-work-test-01"
const READ_KEY = "read-key-decide-work-test-02"
const SUP_READ_KEY = "sup-read-key-decide-work-test-03"
const SUP_KEY = "sup-write-key-decide-work-test-04"
const DECIDE_KEY = "decide-key-decide-work-test-05"

const SHA256_A = "1".repeat(64)
const SHA256_B = "2".repeat(64)
const COMMIT_SHA_40 = "0123456789abcdef0123456789abcdef01234567"
const COMMIT_SHA_64 = "fedcba9876543210".repeat(4)

const TEST_CATALOG = {
  focusProfiles: {
    "batch-implement": ["domain:general-development"],
    "verify-and-test": ["domain:testing-and-reliability"],
  },
  abilities: ["domain:general-development", "domain:testing-and-reliability"],
}

async function startServer(
  store: MemoryStore,
  clock: { now: Date },
): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    readToken: READ_KEY,
    superviseReadToken: SUP_READ_KEY,
    superviseToken: SUP_KEY,
    decideToken: DECIDE_KEY,
    host: "127.0.0.1",
    port: 0,
    now: () => clock.now,
    focusOptions: {
      readCatalog: () => TEST_CATALOG,
      publishFocus: async () => {},
    },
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

test("decide reads named tasks, checks batches, applies decisions idempotently once, and refuses disallowed mutations (SRQ-RAT-202)", async () => {
  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-28T23:00:00.000Z") }
  const work = new WorkEngine(store)

  const t1 = (await work.createTask({ project: "rattorney", title: "Task needing approval", status: "backlog", now: clock.now })).value!
  const t2 = (await work.createTask({ project: "rattorney", title: "Second task", status: "open", now: clock.now })).value!
  const tVetoed = (await work.createTask({ project: "rattorney", title: "Vetoed task", status: "open", now: clock.now })).value!
  await work.recordVeto({ taskId: tVetoed.id, reason: "Vetoed by developer", by: "developer", now: clock.now })

  const s1 = deriveShortTaskId(t1.id)
  const s2 = deriveShortTaskId(t2.id)
  const sVetoed = deriveShortTaskId(tVetoed.id)

  const server = await startServer(store, clock)
  try {
    // 1. Read single named task + decision arrival check (false before apply)
    const getBefore = await call(
      server,
      `/decide/tasks/${s1}?approvalId=apr-100&contentHash=${SHA256_A}`,
      { key: DECIDE_KEY },
    )
    assert.equal(getBefore.status, 200)
    const beforeBody = (await getBefore.json()) as {
      task: SuperviseTaskView
      decisionRecorded: boolean
      decisionNote: TaskNote | null
    }
    assert.equal(beforeBody.task.id, t1.id)
    assert.equal(beforeBody.decisionRecorded, false)
    assert.equal(beforeBody.decisionNote, null)

    // 2. Batch staleness check across multiple named tasks in one request
    const batchCheck = await call(server, "/decide/tasks/check", {
      key: DECIDE_KEY,
      body: { taskIds: [s1, t2.id, "t-000000"] },
    })
    assert.equal(batchCheck.status, 200)
    const batchBody = (await batchCheck.json()) as {
      tasks: Array<{ requestedId: string; found: boolean; task?: SuperviseTaskView }>
    }
    assert.equal(batchBody.tasks.length, 3)
    assert.equal(batchBody.tasks[0].found, true)
    assert.equal(batchBody.tasks[0].task?.id, t1.id)
    assert.equal(batchBody.tasks[1].found, true)
    assert.equal(batchBody.tasks[1].task?.id, t2.id)
    assert.equal(batchBody.tasks[2].found, false)

    // 3. Apply approved decision to status, tags, isolated batch, body, and verification checks
    const applyPayload = {
      approvalId: "apr-100",
      contentHash: SHA256_A,
      noteText: "Developer approved option A: open, tag, add checks, and mark isolated batch",
      changes: {
        status: "open",
        tags: ["approved", "phase:1"],
        batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05 },
        body: "Clarified body after developer decision.",
        verification: ["Unit test passes", { check: "Docs updated", status: "pending" }],
      },
    }
    const firstApply = await call(server, `/decide/tasks/${s1}/apply`, {
      key: DECIDE_KEY,
      body: applyPayload,
    })
    assert.equal(firstApply.status, 200)
    const appliedBody = (await firstApply.json()) as {
      applied: boolean
      alreadyApplied: boolean
      task: SuperviseTaskView
      decisionNote: TaskNote
    }
    assert.equal(appliedBody.applied, true)
    assert.equal(appliedBody.alreadyApplied, false)
    assert.equal(appliedBody.task.status, "open")
    assert.deepEqual(appliedBody.task.tags, ["approved", "phase:1"])
    assert.equal(appliedBody.task.batch?.model, "minimax-m3.1-flash")
    assert.equal(appliedBody.task.batch?.requiresIsolation, true)
    assert.equal(appliedBody.task.body, "Clarified body after developer decision.")
    assert.equal(appliedBody.task.verification.length, 2)
    assert.equal(appliedBody.task.notes.length, 1)
    assert.equal(appliedBody.decisionNote.kind, "decision")
    assert.equal(appliedBody.decisionNote.approvalId, "apr-100")
    assert.equal(appliedBody.decisionNote.contentHash, SHA256_A)

    // 4. Replaying the exact same decision applies ONCE (idempotent!)
    const replay = await call(server, `/decide/tasks/${s1}/apply`, {
      key: DECIDE_KEY,
      body: applyPayload,
    })
    assert.equal(replay.status, 200)
    const replayBody = (await replay.json()) as {
      applied: boolean
      alreadyApplied: boolean
      task: SuperviseTaskView
    }
    assert.equal(replayBody.applied, false)
    assert.equal(replayBody.alreadyApplied, true)
    assert.equal(replayBody.task.notes.length, 1)

    // Conflicting hash on same approvalId is refused (409)
    const conflictReplay = await call(server, `/decide/tasks/${s1}/apply`, {
      key: DECIDE_KEY,
      body: { ...applyPayload, contentHash: SHA256_B },
    })
    assert.equal(conflictReplay.status, 409)

    // Arrival check now reports decisionRecorded: true
    const getAfter = await call(
      server,
      `/decide/tasks/${s1}?approvalId=apr-100&contentHash=${SHA256_A}`,
      { key: DECIDE_KEY },
    )
    assert.equal(getAfter.status, 200)
    assert.equal(((await getAfter.json()) as { decisionRecorded: boolean }).decisionRecorded, true)

    // 5. Terminal allowlisted decision (`declined` / `dropped`) succeeds and replays idempotently
    const dropPayload = {
      approvalId: "apr-drop-2",
      contentHash: SHA256_B,
      noteText: "Developer declined task 2",
      changes: { status: "declined" },
    }
    const dropRes = await call(server, `/decide/tasks/${s2}/apply`, { key: DECIDE_KEY, body: dropPayload })
    assert.equal(dropRes.status, 200)
    assert.equal(((await dropRes.json()) as { task: SuperviseTaskView }).task.status, "declined")
    const dropReplay = await call(server, `/decide/tasks/${s2}/apply`, { key: DECIDE_KEY, body: dropPayload })
    assert.equal(dropReplay.status, 200)
    assert.equal(((await dropReplay.json()) as { alreadyApplied: boolean }).alreadyApplied, true)

    // 6. Disallowed statuses, fields, veto mutations, vetoed batch marks, and second-task targets are refused
    const forbiddenApplies: Array<{ label: string; target: string; body: Record<string, unknown>; expected: number }> = [
      {
        label: "status ongoing",
        target: s1,
        body: { approvalId: "apr-bad-1", contentHash: SHA256_B, noteText: "x", changes: { status: "ongoing" } },
        expected: 403,
      },
      {
        label: "status resolved",
        target: s1,
        body: { approvalId: "apr-bad-2", contentHash: SHA256_B, noteText: "x", changes: { status: "resolved" } },
        expected: 403,
      },
      {
        label: "mutate claim",
        target: s1,
        body: { approvalId: "apr-bad-3", contentHash: SHA256_B, noteText: "x", changes: { claim: null } },
        expected: 403,
      },
      {
        label: "mutate requestIds",
        target: s1,
        body: { approvalId: "apr-bad-4", contentHash: SHA256_B, noteText: "x", changes: { requestIds: ["r1"] } },
        expected: 403,
      },
      {
        label: "mutate delivery",
        target: s1,
        body: { approvalId: "apr-bad-5", contentHash: SHA256_B, noteText: "x", changes: { delivery: { next: "close" } } },
        expected: 403,
      },
      {
        label: "clear veto",
        target: sVetoed,
        body: { approvalId: "apr-bad-6", contentHash: SHA256_B, noteText: "x", changes: { veto: null } },
        expected: 403,
      },
      {
        label: "second task via mismatched taskId",
        target: s1,
        body: { taskId: t2.id, approvalId: "apr-bad-7", contentHash: SHA256_B, noteText: "x", changes: { body: "x" } },
        expected: 403,
      },
      {
        label: "second task via taskIds list",
        target: s1,
        body: { taskIds: [t1.id, t2.id], approvalId: "apr-bad-8", contentHash: SHA256_B, noteText: "x", changes: {} },
        expected: 403,
      },
      {
        label: "batch mark on vetoed task",
        target: sVetoed,
        body: {
          approvalId: "apr-bad-9",
          contentHash: SHA256_B,
          noteText: "x",
          changes: { batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05 } },
        },
        expected: 409,
      },
      {
        label: "batch mark with requiresIsolation false",
        target: s1,
        body: {
          approvalId: "apr-bad-10",
          contentHash: SHA256_B,
          noteText: "x",
          changes: { batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05, requiresIsolation: false } },
        },
        expected: 400,
      },
      {
        label: "non-array tags",
        target: s1,
        body: {
          approvalId: "apr-bad-11",
          contentHash: SHA256_B,
          noteText: "x",
          changes: { tags: "not-an-array" },
        },
        expected: 400,
      },
      {
        label: "caller-supplied sessionId spoof",
        target: s1,
        body: {
          sessionId: "ses_other",
          approvalId: "apr-bad-12",
          contentHash: SHA256_B,
          noteText: "x",
          changes: {},
        },
        expected: 403,
      },
    ]
    for (const c of forbiddenApplies) {
      const res = await call(server, `/decide/tasks/${c.target}/apply`, { key: DECIDE_KEY, body: c.body })
      assert.equal(res.status, c.expected, `decide apply (${c.label}) must return ${c.expected}`)
    }

    // 7. decide cannot reach /supervise/*, /work/*, /read/ongoing, /health/store, /store/<op>, /mcp
    for (const req of [
      { path: "/supervise/tasks", method: "GET" },
      { path: "/decide/tasks", method: "GET" },
      { path: "/work/tokens", method: "POST", body: { taskId: t1.id } },
      { path: `/tasks/${s1}/delivery/merged`, method: "POST", body: { landedCommits: [COMMIT_SHA_40] } },
      { path: "/read/ongoing", method: "GET" },
      { path: "/health/store", method: "GET" },
      { path: "/store/listTasks", method: "POST", body: {} },
      { path: "/mcp", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    ]) {
      const res = await call(server, req.path, { key: DECIDE_KEY, method: req.method, body: req.body })
      assert.equal(res.status, 403, `decide ${req.method} ${req.path} must return 403`)
      const text = await res.text()
      assert.ok(!text.includes(DECIDE_KEY))
      assert.ok(!text.includes(FULL_KEY))
    }
  } finally {
    await server.close()
  }
})

test("work token is minted only by full token, scoped strictly to bound task, supports explicit SHA checks without local git, and invalidates immediately on claim end/expiry/re-claim (SRQ-RAT-203)", async () => {
  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-28T23:00:00.000Z") }
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => TEST_CATALOG,
    publishFocus: async () => {},
  })

  const bound = (
    await work.createTask({
      project: "rattorney",
      title: "Isolated coding task",
      verification: [
        { check: "Targeted test passes", status: "pending" },
        { check: "Full test suite passes", status: "pending" },
      ],
      taskFocus: [
        { label: "Implement feature", profile: "batch-implement" },
        { label: "Verify suite", profile: "verify-and-test" },
      ],
      now: clock.now,
    })
  ).value!
  const other = (
    await work.createTask({
      project: "rattorney",
      title: "Other unrelated task",
      verification: [{ check: "Other check", status: "pending" }],
      now: clock.now,
    })
  ).value!

  const boundShort = deriveShortTaskId(bound.id)
  const otherShort = deriveShortTaskId(other.id)
  const server = await startServer(store, clock)
  try {
    // 1. Minting fails for unclaimed task (409)
    assert.equal(
      (await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: boundShort } })).status,
      409,
    )

    // Claim the task and attach a remote-only unlanded delivery checkpoint (worktree does NOT exist locally)
    const claimRes = await work.claimTask({
      taskId: bound.id,
      sessionId: "ses_worker_1",
      branch: "session/ses_worker_1",
      worktree: "/nonexistent/remote-coding-container/wt",
      leaseMs: 30 * 60_000,
      now: clock.now,
    })
    assert.equal(claimRes.ok, true)
    await work.updateTask(
      bound.id,
      {
        delivery: {
          next: "verify",
          branch: "session/ses_worker_1",
          worktree: "/nonexistent/remote-coding-container/wt",
          headSha: COMMIT_SHA_40,
        },
      },
      { sessionId: "ses_worker_1", attempt: 1, now: clock.now },
    )

    // 2. Non-full tokens (supervise-read, supervise, decide, read) CANNOT mint a work token (403)
    for (const key of [READ_KEY, SUP_READ_KEY, SUP_KEY, DECIDE_KEY]) {
      const res = await call(server, "/work/tokens", { key, body: { taskId: boundShort } })
      assert.equal(res.status, 403, "only full token may mint work tokens")
    }

    // Mismatched sessionId or attempt is refused (409)
    assert.equal(
      (await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: boundShort, sessionId: "wrong" } })).status,
      409,
    )
    assert.equal(
      (await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: boundShort, attempt: 99 } })).status,
      409,
    )

    // 3. Full token mints work token for active claim (201)
    const mintRes = await call(server, "/work/tokens", {
      key: FULL_KEY,
      body: { taskId: boundShort, sessionId: "ses_worker_1", attempt: 1 },
    })
    assert.equal(mintRes.status, 201)
    const minted = (await mintRes.json()) as {
      token: string
      taskId: string
      shortId: string
      sessionId: string
      attempt: number
    }
    assert.equal(minted.taskId, bound.id)
    assert.equal(minted.shortId, boundShort)
    assert.equal(minted.sessionId, "ses_worker_1")
    assert.equal(minted.attempt, 1)
    const workKey = minted.token

    // 4. Allowed operations on bound task: read, verification with explicit full commit SHA (no local git!), focus steps, non-decision notes
    const readBound = await call(server, `/work/tasks/${boundShort}`, { key: workKey })
    assert.equal(readBound.status, 200)
    assert.equal(((await readBound.json()) as { task: SuperviseTaskView }).task.id, bound.id)

    const verify40 = await call(server, `/work/tasks/${boundShort}/verification`, {
      key: workKey,
      body: { index: 1, status: "passed", comment: "Passed in container", revision: COMMIT_SHA_40 },
    })
    assert.equal(verify40.status, 200)
    const verified1 = ((await verify40.json()) as { task: SuperviseTaskView }).task
    assert.equal(verified1.verification[0].status, "passed")
    assert.equal(verified1.verification[0].revision, COMMIT_SHA_40)

    const verify64 = await call(server, `/work/tasks/${boundShort}/verification`, {
      key: workKey,
      body: { index: 2, status: "passed", revision: COMMIT_SHA_64 },
    })
    assert.equal(verify64.status, 200)
    assert.equal(((await verify64.json()) as { task: SuperviseTaskView }).task.verification[1].revision, COMMIT_SHA_64)

    // Malformed or missing revision SHA on a delivery-pinned remote task is refused (400)
    assert.equal(
      (
        await call(server, `/work/tasks/${boundShort}/verification`, {
          key: workKey,
          body: { index: 1, status: "passed", revision: "not-a-full-sha" },
        })
      ).status,
      400,
    )
    assert.equal(
      (
        await call(server, `/work/tasks/${boundShort}/verification`, {
          key: workKey,
          body: { index: 1, status: "passed" },
        })
      ).status,
      400,
    )

    // Focus steps advance strictly in order
    const stepOutOfOrder = await call(server, `/work/tasks/${boundShort}/focus-step`, {
      key: workKey,
      body: { action: "conclude", step: 2, evidence: "Too early" },
    })
    assert.equal(stepOutOfOrder.status, 400)

    const step1 = await call(server, `/work/tasks/${boundShort}/focus-step`, {
      key: workKey,
      body: { action: "conclude", step: 1, evidence: "Implemented cleanly" },
    })
    assert.equal(step1.status, 200)
    const afterStep1 = ((await step1.json()) as { task: SuperviseTaskView }).task
    assert.equal(afterStep1.taskFocus?.[0].status, "completed")
    assert.equal(afterStep1.taskFocus?.[1].status, "active")

    const step2 = await call(server, `/work/tasks/${boundShort}/focus-step`, {
      key: workKey,
      body: { action: "skip", step: 2, reason: "Covered by step 1" },
    })
    assert.equal(step2.status, 200)
    assert.equal(((await step2.json()) as { task: SuperviseTaskView }).task.taskFocus?.[1].status, "skipped")

    // Non-decision notes succeed
    const noteOk = await call(server, `/work/tasks/${boundShort}/notes`, {
      key: workKey,
      body: { kind: "handoff", text: "Ready for worker landing" },
    })
    assert.equal(noteOk.status, 200)

    // 5. Every disallowed action, other task, or other route returns 403
    const forbiddenWork: Array<{ path: string; method?: string; body?: unknown }> = [
      {
        path: `/work/tasks/${boundShort}/notes`,
        method: "POST",
        body: { kind: "decision", text: "Forged approval", approvalId: "apr-x", contentHash: SHA256_A },
      },
      { path: `/work/tasks/${otherShort}`, method: "GET" },
      { path: `/work/tasks/${otherShort}/notes`, method: "POST", body: { kind: "info", text: "Wrong task" } },
      { path: "/work/tasks/t-000000", method: "GET" },
      { path: `/work/tasks/${boundShort}`, method: "PATCH", body: { status: "blocked" } },
      { path: `/work/tasks/${boundShort}/close`, method: "POST", body: { resolution: "completed" } },
      { path: `/work/tasks/${boundShort}/batch`, method: "POST", body: { model: "minimax-m3.1-flash", roomEstimate: 0.05 } },
      { path: `/work/tasks/${boundShort}/veto`, method: "DELETE" },
      { path: "/work/tokens", method: "POST", body: { taskId: boundShort } },
      { path: `/tasks/${boundShort}/delivery/merged`, method: "POST", body: { landedCommits: [COMMIT_SHA_40] } },
      { path: "/supervise/tasks", method: "GET" },
      { path: `/supervise/tasks/${boundShort}/close`, method: "POST", body: { resolution: "completed" } },
      { path: `/decide/tasks/${boundShort}`, method: "GET" },
      { path: "/read/ongoing", method: "GET" },
      { path: "/health/store", method: "GET" },
      { path: "/store/listTasks", method: "POST", body: {} },
      { path: "/mcp", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    ]
    for (const req of forbiddenWork) {
      const res = await call(server, req.path, { key: workKey, method: req.method, body: req.body })
      assert.equal(res.status, 403, `work ${req.method ?? "GET"} ${req.path} must return 403`)
      const text = await res.text()
      assert.ok(!text.includes(workKey))
      assert.ok(!text.includes(FULL_KEY))
    }

    // 6a. Immediate invalidation on claim release
    await work.releaseTask({ taskId: bound.id, sessionId: "ses_worker_1", now: clock.now })
    assert.equal((await call(server, `/work/tasks/${boundShort}`, { key: workKey })).status, 401)
    assert.equal(
      (await call(server, `/work/tasks/${boundShort}/notes`, { key: workKey, body: { text: "Too late" } })).status,
      401,
    )

    // 6b. Re-claim creates attempt 2 -> mint token for attempt 2, then expire via clock
    await work.claimTask({ taskId: bound.id, sessionId: "ses_worker_2", leaseMs: 10 * 60_000, now: clock.now })
    const mint2 = await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: boundShort } })
    assert.equal(mint2.status, 201)
    const workKey2 = ((await mint2.json()) as { token: string; attempt: number }).token
    assert.equal((await call(server, `/work/tasks/${boundShort}`, { key: workKey2 })).status, 200)

    // Advance clock past 10-minute lease -> immediately unauthorized (401)
    clock.now = new Date(clock.now.getTime() + 11 * 60_000)
    assert.equal((await call(server, `/work/tasks/${boundShort}`, { key: workKey2 })).status, 401)

    // 6c. Re-claim creates attempt 3 -> mint token for attempt 3, then supersede with attempt 4
    await work.claimTask({ taskId: bound.id, sessionId: "ses_worker_3", leaseMs: 10 * 60_000, now: clock.now })
    const mint3 = await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: boundShort } })
    assert.equal(mint3.status, 201)
    const workKey3 = ((await mint3.json()) as { token: string }).token
    // Supersede after lease runs out by another session
    clock.now = new Date(clock.now.getTime() + 11 * 60_000)
    await work.claimTask({ taskId: bound.id, sessionId: "ses_worker_4", leaseMs: 30 * 60_000, now: clock.now })
    assert.equal((await call(server, `/work/tasks/${boundShort}`, { key: workKey3 })).status, 401)

    // 6d. Closing the task invalidates its live work token immediately; minting for a vetoed claimed task is refused (409)
    const vetoedClaimed = (await work.createTask({ project: "rattorney", title: "Vetoed after claim", now: clock.now })).value!
    await work.claimTask({ taskId: vetoedClaimed.id, sessionId: "ses_v", leaseMs: 30 * 60_000, now: clock.now })
    await work.recordVeto({ taskId: vetoedClaimed.id, reason: "Vetoed", now: clock.now })
    assert.equal(
      (await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: deriveShortTaskId(vetoedClaimed.id) } })).status,
      409,
    )

    const mint4 = await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: boundShort } })
    assert.equal(mint4.status, 201)
    const workKey4 = ((await mint4.json()) as { token: string }).token
    assert.equal((await call(server, `/work/tasks/${boundShort}`, { key: workKey4 })).status, 200)
    const dropRes = await work.closeTask({ taskId: bound.id, resolution: "dropped", sessionId: "ses_worker_4", force: true, now: clock.now })
    assert.equal(dropRes.ok, true)
    assert.equal((await call(server, `/work/tasks/${boundShort}`, { key: workKey4 })).status, 401)

    // Also prove closing as completed invalidates a live work token immediately
    const completable = (await work.createTask({ project: "rattorney", title: "Close completed test", now: clock.now })).value!
    const completableShort = deriveShortTaskId(completable.id)
    assert.equal((await work.claimTask({ taskId: completable.id, sessionId: "ses_done", leaseMs: 30 * 60_000, now: clock.now })).ok, true)
    const mint5 = await call(server, "/work/tokens", { key: FULL_KEY, body: { taskId: completableShort } })
    assert.equal(mint5.status, 201)
    const workKey5 = ((await mint5.json()) as { token: string }).token
    assert.equal((await call(server, `/work/tasks/${completableShort}`, { key: workKey5 })).status, 200)
    const doneRes = await work.closeTask({ taskId: completable.id, resolution: "completed", sessionId: "ses_done", now: clock.now })
    assert.equal(doneRes.ok, true)
    assert.equal((await call(server, `/work/tasks/${completableShort}`, { key: workKey5 })).status, 401)
  } finally {
    await server.close()
  }
})

test("missing, malformed, or unknown bearer tokens receive 401 across all narrow routes without naming scopes (SRQ-RAT-199)", async () => {
  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-28T23:00:00.000Z") }
  const work = new WorkEngine(store)
  const t = (await work.createTask({ project: "rattorney", title: "Auth check task", now: clock.now })).value!
  const shortId = deriveShortTaskId(t.id)
  const server = await startServer(store, clock)
  try {
    const authCases = [
      undefined,
      ["Basic", "dXNlcjpwYXNz"].join(" "),
      ["Bearer", "   "].join(" "),
      ["Bearer", "totally-unknown-key"].join(" "),
    ]
    const routes: Array<{ path: string; method: string; body?: unknown }> = [
      { path: "/supervise/tasks", method: "POST", body: { project: "rattorney", title: "x" } },
      { path: `/supervise/tasks/${shortId}/veto`, method: "POST", body: {} },
      { path: `/decide/tasks/${shortId}`, method: "GET" },
      { path: "/decide/tasks/check", method: "POST", body: { taskIds: [shortId] } },
      { path: `/decide/tasks/${shortId}/apply`, method: "POST", body: {} },
      { path: "/work/tokens", method: "POST", body: { taskId: shortId } },
      { path: `/work/tasks/${shortId}`, method: "GET" },
      { path: "/store/listTasks", method: "POST", body: {} },
      { path: "/mcp", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    ]
    for (const authHeader of authCases) {
      for (const req of routes) {
        const res = await call(server, req.path, { authHeader, method: req.method, body: req.body })
        assert.equal(res.status, 401, `${authHeader ?? "no auth"} on ${req.method} ${req.path} must return 401`)
        const text = await res.text()
        for (const forbiddenLeak of [FULL_KEY, SUP_KEY, DECIDE_KEY, "supervise", "decide", "work"]) {
          assert.ok(!text.includes(forbiddenLeak), `401 body must not leak "${forbiddenLeak}"`)
        }
      }
    }
  } finally {
    await server.close()
  }
})
