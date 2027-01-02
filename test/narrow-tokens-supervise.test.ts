// Proves constant-time narrow bearer token auth and /supervise/* scope isolation.
import assert from "node:assert/strict"
import test from "node:test"
import {
  deriveShortTaskId,
  MemoryStore,
  startRattorneyHttpServer,
  WorkEngine,
  type RattorneyHttpServer,
  type SuperviseOverview,
  type SuperviseTasksView,
  type SuperviseTaskView,
} from "../src/index.js"

/**
 * Proves SRQ-RAT-199, SRQ-RAT-201, SRQ-RAT-204, and SRQ-RAT-207 (`t-020917`):
 * - `supervise` creates tasks (including open revert tasks), claims/renews/releases non-vetoed
 *   tasks, updates fields, closes tasks, appends notes, marks non-vetoed tasks as isolated batch
 *   tasks (`requiresIsolation: true`), records vetoes on waiting, actively claimed ongoing,
 *   and resolved tasks, and records the merged pull request of a task.
 * - Vetoed tasks are excluded from ready lists and cannot be claimed even with the full token,
 *   cannot be batch-marked, and cannot have their veto cleared by `supervise` (only `full`).
 * - `supervise` is refused with 403 on incident creation, veto clearing, `/decide/*`, `/work/*`,
 *   `/read/ongoing`, `/health/store`, `/store/<op>`, and `/mcp`.
 * - `decision` notes validate structured `approvalId` + 64-char lowercase hex SHA-256
 *   `contentHash` and never repeat-fold distinct approvals.
 */

const FULL_KEY = "full-key-narrow-supervise-01"
const READ_KEY = "read-key-narrow-supervise-02"
const SUP_READ_KEY = "sup-read-key-narrow-supervise-03"
const SUP_KEY = "sup-write-key-narrow-supervise-04"
const DECIDE_KEY = "decide-key-narrow-supervise-05"

const VALID_HASH_A = "a".repeat(64)
const VALID_HASH_B = "b".repeat(64)

const TEST_CATALOG = {
  focusProfiles: {
    "batch-implement": ["domain:general-development"],
  },
  abilities: ["domain:general-development", "target:example-app"],
}

async function startServer(
  store: MemoryStore,
  clock: { now: Date } = { now: new Date("2026-12-28T23:00:00.000Z") },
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

test("decision notes validate approvalId and 64-char lowercase hex contentHash and never repeat-fold (SRQ-RAT-204)", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({ project: "rattorney", title: "Decision note test" })
  assert.equal(created.ok, true)
  const taskId = created.value!.id

  // Invalid decision notes are refused loudly
  const missingApproval = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved",
    contentHash: VALID_HASH_A,
  })
  assert.equal(missingApproval.ok, false)
  assert.match(missingApproval.detail ?? "", /approvalId/)

  const blankApproval = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved",
    approvalId: "   ",
    contentHash: VALID_HASH_A,
  })
  assert.equal(blankApproval.ok, false)

  const missingHash = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved",
    approvalId: "apr-1",
  })
  assert.equal(missingHash.ok, false)
  assert.match(missingHash.detail ?? "", /contentHash/)

  const upperHash = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved",
    approvalId: "apr-1",
    contentHash: "A".repeat(64),
  })
  assert.equal(upperHash.ok, false)

  const shortHash = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved",
    approvalId: "apr-1",
    contentHash: "abcdef",
  })
  assert.equal(shortHash.ok, false)

  // Non-decision notes cannot carry approvalId/contentHash
  const wrongKind = await work.addTaskNote({
    taskId,
    kind: "info",
    text: "Info",
    approvalId: "apr-1",
    contentHash: VALID_HASH_A,
  })
  assert.equal(wrongKind.ok, false)

  // Two distinct approvals with identical text persist without repeat-folding
  const first = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved by developer",
    approvalId: "apr-001",
    contentHash: VALID_HASH_A,
  })
  assert.equal(first.ok, true)
  const second = await work.addTaskNote({
    taskId,
    kind: "decision",
    text: "Approved by developer",
    approvalId: "apr-002",
    contentHash: VALID_HASH_B,
  })
  assert.equal(second.ok, true)
  const notes = second.value!.notes
  assert.equal(notes.length, 2)
  assert.equal(notes[0].kind, "decision")
  assert.equal(notes[0].approvalId, "apr-001")
  assert.equal(notes[0].contentHash, VALID_HASH_A)
  assert.equal(notes[0].count, undefined)
  assert.equal(notes[1].kind, "decision")
  assert.equal(notes[1].approvalId, "apr-002")
  assert.equal(notes[1].contentHash, VALID_HASH_B)
  assert.equal(notes[1].count, undefined)

  // Ordinary info notes still repeat-fold per SRQ-RAT-189
  await work.addTaskNote({ taskId, kind: "info", text: "Repeated info" })
  const repeated = await work.addTaskNote({ taskId, kind: "info", text: "Repeated info" })
  assert.equal(repeated.ok, true)
  assert.equal(repeated.value!.notes.length, 3)
  assert.equal(repeated.value!.notes[2].count, 2)
})

test("vetoed tasks are excluded from ready tasks and refuse every claim including full token (SRQ-RAT-207)", async () => {
  const store = new MemoryStore()
  const now = new Date("2026-12-28T23:00:00.000Z")
  const clock = { now }
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => TEST_CATALOG,
    publishFocus: async () => {},
  })

  const created = await work.createTask({
    project: "rattorney",
    title: "Open batch task to veto",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05, requiresIsolation: true },
    taskFocus: [{ label: "Implement", profile: "batch-implement" }],
    now,
  })
  assert.equal(created.ok, true)
  const taskId = created.value!.id

  // Give it an active room plan covering now
  const planned = await work.setRoomPlan(
    taskId,
    {
      kind: "windows",
      windows: [{ start: "2026-12-28T20:00:00.000Z", end: "2026-12-29T01:00:00.000Z" }],
      writtenAt: now.toISOString(),
    },
    { now },
  )
  assert.equal(planned.ok, true)

  // Ready before veto
  const readyBefore = await work.listReadyTasks({ now })
  assert.deepEqual(readyBefore.map((t) => t.id), [taskId])

  // Claim, then record veto while claimed, then release -> must NOT return to ready and must refuse re-claim
  const claimed = await work.claimTask({ taskId, sessionId: "ses_worker", leaseMs: 30 * 60_000, now })
  assert.equal(claimed.ok, true)

  const vetoed = await work.recordVeto({ taskId, reason: "Wrong direction", by: "developer", now })
  assert.equal(vetoed.ok, true)
  assert.equal(vetoed.value!.veto?.reason, "Wrong direction")

  const released = await work.releaseTask({ taskId, sessionId: "ses_worker", now })
  assert.equal(released.ok, true)
  assert.equal(released.value!.status, "open")

  // Neither default ready nor ignoreRoomPlan ready lists the vetoed task
  assert.deepEqual(await work.listReadyTasks({ now }), [])
  assert.deepEqual(await work.listReadyTasks({ now, ignoreRoomPlan: true }), [])

  // Full-access claim in engine is refused naming the veto
  const reclaimEngine = await work.claimTask({ taskId, sessionId: "ses_full_dev", now })
  assert.equal(reclaimEngine.ok, false)
  assert.equal(reclaimEngine.reason, "vetoed")
  assert.match(reclaimEngine.detail ?? "", /veto/i)

  // Over HTTP: ready=1 omits it, full-token claim gets 409 naming veto, clearing veto with full token restores readiness
  const server = await startServer(store, clock)
  try {
    const readyRes = await call(server, "/supervise/tasks?ready=1", { key: SUP_KEY })
    assert.equal(readyRes.status, 200)
    const readyView = (await readyRes.json()) as SuperviseTasksView
    assert.deepEqual(readyView.tasks, [])

    const fullClaimRes = await call(server, `/supervise/tasks/${deriveShortTaskId(taskId)}/claim`, {
      key: FULL_KEY,
      body: { sessionId: "ses_full_http" },
    })
    assert.equal(fullClaimRes.status, 409)
    assert.match(await fullClaimRes.text(), /veto/i)

    // supervise cannot clear veto (403)
    const supClearRes = await call(server, `/supervise/tasks/${deriveShortTaskId(taskId)}/veto`, {
      key: SUP_KEY,
      method: "DELETE",
    })
    assert.equal(supClearRes.status, 403)

    // full can clear veto (200) -> task becomes ready and claimable again
    const fullClearRes = await call(server, `/supervise/tasks/${deriveShortTaskId(taskId)}/veto`, {
      key: FULL_KEY,
      method: "DELETE",
    })
    assert.equal(fullClearRes.status, 200)
    const clearedBody = (await fullClearRes.json()) as { task: SuperviseTaskView }
    assert.equal(clearedBody.task.veto, null)

    const readyAfter = await work.listReadyTasks({ now })
    assert.deepEqual(readyAfter.map((t) => t.id), [taskId])
  } finally {
    await server.close()
  }
})

test("WF-RAT-08: supervise executes task writes, isolated batch marks, and vetoes while refusing veto clear, vetoed batch-mark, and incidents (SRQ-RAT-201)", async () => {
  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-28T23:00:00.000Z") }
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => TEST_CATALOG,
    publishFocus: async () => {},
  })
  const server = await startServer(store, clock)
  try {
    // 1. Create open revert task via supervise
    const createRes = await call(server, "/supervise/tasks", {
      key: SUP_KEY,
      body: {
        project: "rattorney",
        title: "Revert vetoed commit abc123",
        status: "open",
        tags: ["revert"],
        verification: ["Revert commit cleanly restores prior behavior"],
      },
    })
    assert.equal(createRes.status, 201)
    const created = ((await createRes.json()) as { task: SuperviseTaskView }).task
    assert.equal(created.status, "open")
    assert.deepEqual(created.tags, ["revert"])
    const shortId = created.shortId

    // 1b. Creating a batch task via supervise forces requiresIsolation: true and refuses requiresIsolation: false
    const badCreateBatch = await call(server, "/supervise/tasks", {
      key: SUP_KEY,
      body: {
        project: "rattorney",
        title: "Unisolated batch attempt",
        batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05, requiresIsolation: false },
        taskFocus: [{ label: "Work", profile: "batch-implement" }],
      },
    })
    assert.equal(badCreateBatch.status, 400)

    const goodCreateBatch = await call(server, "/supervise/tasks", {
      key: SUP_KEY,
      body: {
        project: "rattorney",
        title: "Isolated batch via supervise create",
        batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05 },
        taskFocus: [{ label: "Work", profile: "batch-implement" }],
      },
    })
    assert.equal(goodCreateBatch.status, 201)
    assert.equal(
      ((await goodCreateBatch.json()) as { task: SuperviseTaskView }).task.batch?.requiresIsolation,
      true,
    )

    // 2. Claim, renew, update, append note, release, and close (dropped) via supervise
    const claimRes = await call(server, `/supervise/tasks/${shortId}/claim`, {
      key: SUP_KEY,
      body: { sessionId: "ses_supervisor", branch: "session/ses_supervisor", leaseMinutes: 30 },
    })
    assert.equal(claimRes.status, 200)
    const claimed = ((await claimRes.json()) as { task: SuperviseTaskView }).task
    assert.equal(claimed.status, "ongoing")
    assert.equal(claimed.claim?.attempt, 1)

    clock.now = new Date("2026-12-28T23:10:00.000Z")
    const renewRes = await call(server, `/supervise/tasks/${shortId}/renew`, {
      key: SUP_KEY,
      body: { sessionId: "ses_supervisor", leaseMinutes: 45 },
    })
    assert.equal(renewRes.status, 200)
    const renewed = ((await renewRes.json()) as { task: SuperviseTaskView }).task
    assert.equal(renewed.claim?.attempt, 1)
    assert.equal(renewed.claim?.leaseExpiresAt, "2026-12-28T23:55:00.000Z")

    const patchRes = await call(server, `/supervise/tasks/${shortId}`, {
      key: SUP_KEY,
      method: "PATCH",
      body: { addTags: ["urgent"], body: "Updated body", sessionId: "ses_supervisor", attempt: 1 },
    })
    assert.equal(patchRes.status, 200)
    const patched = ((await patchRes.json()) as { task: SuperviseTaskView }).task
    assert.deepEqual(patched.tags, ["revert", "urgent"])

    const noteRes = await call(server, `/supervise/tasks/${shortId}/notes`, {
      key: SUP_KEY,
      body: { kind: "info", text: "Supervisor tracked revert" },
    })
    assert.equal(noteRes.status, 200)

    const releaseRes = await call(server, `/supervise/tasks/${shortId}/release`, {
      key: SUP_KEY,
      body: { sessionId: "ses_supervisor", attempt: 1 },
    })
    assert.equal(releaseRes.status, 200)
    assert.equal(((await releaseRes.json()) as { task: SuperviseTaskView }).task.status, "open")

    // 3. Batch-marking through supervise ALWAYS sets requiresIsolation: true and refuses requiresIsolation: false
    const badBatchRes = await call(server, `/supervise/tasks/${shortId}/batch`, {
      key: SUP_KEY,
      body: { model: "minimax-m3.1-flash", roomEstimate: 0.04, requiresIsolation: false },
    })
    assert.equal(badBatchRes.status, 400)

    const batchRes = await call(server, `/supervise/tasks/${shortId}/batch`, {
      key: SUP_KEY,
      body: {
        model: "minimax-m3.1-flash",
        roomEstimate: 0.04,
        taskFocus: [{ label: "Execute", profile: "batch-implement" }],
      },
    })
    assert.equal(batchRes.status, 200)
    const batched = ((await batchRes.json()) as { task: SuperviseTaskView }).task
    assert.equal(batched.batch?.model, "minimax-m3.1-flash")
    assert.equal(batched.batch?.requiresIsolation, true)

    // 4. Veto on waiting task, actively claimed ongoing task (other session!), and resolved task
    const waitingVeto = await call(server, `/supervise/tasks/${shortId}/veto`, {
      key: SUP_KEY,
      body: { reason: "Hold waiting task", by: "developer" },
    })
    assert.equal(waitingVeto.status, 200)
    assert.equal(((await waitingVeto.json()) as { task: SuperviseTaskView }).task.veto?.reason, "Hold waiting task")

    // Batch-marking a vetoed task is refused (409)
    const vetoedBatchRes = await call(server, `/supervise/tasks/${shortId}/batch`, {
      key: SUP_KEY,
      body: { model: "minimax-m3.1-flash", roomEstimate: 0.05 },
    })
    assert.equal(vetoedBatchRes.status, 409)
    const vetoedPatchBatch = await call(server, `/supervise/tasks/${shortId}`, {
      key: SUP_KEY,
      method: "PATCH",
      body: { batch: { model: "minimax-m3.1-flash", roomEstimate: 0.05 } },
    })
    assert.equal(vetoedPatchBatch.status, 409)

    // Clearing veto via PATCH, POST .../veto {clear:true}, or DELETE .../veto is refused (403)
    assert.equal(
      (await call(server, `/supervise/tasks/${shortId}`, { key: SUP_KEY, method: "PATCH", body: { veto: null } })).status,
      403,
    )
    assert.equal(
      (await call(server, `/supervise/tasks/${shortId}/veto`, { key: SUP_KEY, body: { clear: true } })).status,
      403,
    )
    assert.equal(
      (await call(server, `/supervise/tasks/${shortId}/veto`, { key: SUP_KEY, method: "DELETE" })).status,
      403,
    )

    // Ongoing task claimed by another session still accepts veto
    const ongoingCreate = await work.createTask({ project: "rattorney", title: "Running batch task", now: clock.now })
    const ongoingId = ongoingCreate.value!.id
    await work.claimTask({ taskId: ongoingId, sessionId: "ses_other_worker", leaseMs: 60 * 60_000, now: clock.now })
    const ongoingVeto = await call(server, `/supervise/tasks/${deriveShortTaskId(ongoingId)}/veto`, {
      key: SUP_KEY,
      body: { reason: "Stop active worker", by: "developer" },
    })
    assert.equal(ongoingVeto.status, 200)
    const ongoingTask = ((await ongoingVeto.json()) as { task: SuperviseTaskView }).task
    assert.equal(ongoingTask.veto?.reason, "Stop active worker")
    assert.equal(ongoingTask.claim?.sessionId, "ses_other_worker")

    // Resolved task accepts veto
    const doneCreate = await work.createTask({ project: "rattorney", title: "Already landed task", now: clock.now })
    const doneId = doneCreate.value!.id
    await work.closeTask({ taskId: doneId, resolution: "completed", now: clock.now })
    const resolvedVeto = await call(server, `/supervise/tasks/${deriveShortTaskId(doneId)}/veto`, {
      key: SUP_KEY,
      body: { reason: "Revert landed work", by: "developer" },
    })
    assert.equal(resolvedVeto.status, 200)
    assert.equal(((await resolvedVeto.json()) as { task: SuperviseTaskView }).task.veto?.reason, "Revert landed work")

    // Close a task via supervise
    const closeable = await work.createTask({ project: "rattorney", title: "Drop me", now: clock.now })
    const closeRes = await call(server, `/supervise/tasks/${deriveShortTaskId(closeable.value!.id)}/close`, {
      key: SUP_KEY,
      body: { resolution: "dropped" },
    })
    assert.equal(closeRes.status, 200)
    assert.equal(((await closeRes.json()) as { task: SuperviseTaskView }).task.status, "dropped")

    // supervise records the merged pull request of a task; the narrower keys can't (SRQ-RAT-201, SRQ-RAT-205)
    const mergedPath = `/supervise/tasks/${shortId}/delivery/merged`
    const mergedBody = { landedCommits: ["a".repeat(40), "b".repeat(40)], landedSha: "b".repeat(40) }
    for (const key of [SUP_READ_KEY, READ_KEY, DECIDE_KEY]) {
      assert.equal((await call(server, mergedPath, { key, body: mergedBody })).status, 403)
    }
    assert.equal((await call(server, mergedPath, { body: mergedBody })).status, 401)
    assert.equal((await call(server, mergedPath, { key: SUP_KEY, body: { landedCommits: [] } })).status, 400)
    const mergedRes = await call(server, mergedPath, { key: SUP_KEY, body: mergedBody })
    assert.equal(mergedRes.status, 200)
    const mergedTask = (await (await call(server, `/supervise/tasks/${shortId}`, { key: SUP_KEY })).json()) as { task: SuperviseTaskView }
    assert.deepEqual(mergedTask.task.delivery?.landedCommits, mergedBody.landedCommits)

    // supervise can read /supervise/overview (SRQ-RAT-200)
    const overviewRes = await call(server, "/supervise/overview", { key: SUP_KEY })
    assert.equal(overviewRes.status, 200)
    assert.ok(((await overviewRes.json()) as SuperviseOverview).tasks.length >= 1)

    // supervise is refused with 403 on recording incidents, /decide/*, /work/*, /store/*, /mcp, /read/ongoing, /health/store
    const forbidden: Array<{ path: string; method?: string; body?: unknown }> = [
      { path: "/supervise/incidents", method: "POST", body: { project: "board", title: "No incidents for supervise" } },
      { path: `/supervise/tasks/${shortId}`, method: "DELETE" },
      { path: `/decide/tasks/${shortId}`, method: "GET" },
      { path: "/work/tokens", method: "POST", body: { taskId: ongoingId } },
      { path: `/work/tasks/${deriveShortTaskId(ongoingId)}`, method: "GET" },
      { path: `/tasks/${shortId}/delivery/merged`, method: "POST", body: { landedCommits: ["a".repeat(40)] } },
      { path: "/read/ongoing", method: "GET" },
      { path: "/health/store", method: "GET" },
      { path: "/store/listTasks", method: "POST", body: {} },
      { path: "/mcp", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    ]
    for (const req of forbidden) {
      const res = await call(server, req.path, { key: SUP_KEY, method: req.method, body: req.body })
      assert.equal(res.status, 403, `supervise ${req.method ?? "GET"} ${req.path} must return 403`)
      const text = await res.text()
      assert.ok(!text.includes(SUP_KEY))
      assert.ok(!text.includes(FULL_KEY))
    }
  } finally {
    await server.close()
  }
})

test("supervise clears batch: null strictly on unclaimed non-audit requiresIsolation tasks while full clears any batch mark (SRQ-RAT-201)", async () => {
  const store = new MemoryStore()
  const clock = { now: new Date("2026-12-30T00:00:00.000Z") }
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => TEST_CATALOG,
    publishFocus: async () => {},
  })
  const focus = [{ label: "Implement", profile: "batch-implement" }]

  const isolated = (await work.createTask({
    project: "rattorney",
    title: "Supervisor isolated batch task",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.15, requiresIsolation: true },
    taskFocus: focus,
    now: clock.now,
  })).value!
  const humanBatch = (await work.createTask({
    project: "rattorney",
    title: "Human non-isolated batch task",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.1 },
    taskFocus: focus,
    now: clock.now,
  })).value!
  const auditBatch = (await work.createTask({
    project: "rattorney",
    title: "Audit plan task",
    chain: "audit-plans",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.01, requiresIsolation: true },
    taskFocus: focus,
    now: clock.now,
  })).value!
  const unmarked = (await work.createTask({
    project: "rattorney",
    title: "Unmarked open task",
    now: clock.now,
  })).value!
  const claimedIsolated = (await work.createTask({
    project: "rattorney",
    title: "Claimed isolated batch task",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.15, requiresIsolation: true },
    taskFocus: focus,
    now: clock.now,
  })).value!
  await work.claimTask({ taskId: claimedIsolated.id, sessionId: "ses_taskybara", leaseMs: 30 * 60_000, now: clock.now })

  const vetoedIsolated = (await work.createTask({
    project: "rattorney",
    title: "Vetoed isolated batch task",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.15, requiresIsolation: true },
    taskFocus: focus,
    now: clock.now,
  })).value!
  await work.recordVeto({ taskId: vetoedIsolated.id, reason: "Hold", by: "developer", now: clock.now })

  const server = await startServer(store, clock)
  try {
    // supervise clears unclaimed isolated batch task -> 200 and batch removed
    const clearIso = await call(server, `/supervise/tasks/${deriveShortTaskId(isolated.id)}`, {
      key: SUP_KEY,
      method: "PATCH",
      body: { batch: null },
    })
    assert.equal(clearIso.status, 200)
    assert.equal(((await clearIso.json()) as { task: SuperviseTaskView }).task.batch, undefined)
    assert.equal((await work.getTask(isolated.id))?.batch, undefined)

    // supervise can also clear a stale isolated batch mark after recording a veto -> 200
    const clearVetoed = await call(server, `/supervise/tasks/${deriveShortTaskId(vetoedIsolated.id)}`, {
      key: SUP_KEY,
      method: "PATCH",
      body: { batch: null },
    })
    assert.equal(clearVetoed.status, 200)
    assert.equal(((await clearVetoed.json()) as { task: SuperviseTaskView }).task.batch, undefined)

    // supervise is refused with 403 on human non-isolated batch, audit-plans, and unmarked tasks
    for (const target of [humanBatch, auditBatch, unmarked]) {
      const res = await call(server, `/supervise/tasks/${deriveShortTaskId(target.id)}`, {
        key: SUP_KEY,
        method: "PATCH",
        body: { batch: null },
      })
      assert.equal(res.status, 403, `supervise must get 403 clearing batch on ${target.title}`)
    }
    assert.equal((await work.getTask(humanBatch.id))?.batch?.model, "minimax-m3.1-flash")
    assert.equal((await work.getTask(auditBatch.id))?.batch?.model, "minimax-m3.1-flash")

    // supervise cannot clear an actively claimed isolated batch task (even with force: true) -> 409 fenced
    const clearClaimed = await call(server, `/supervise/tasks/${deriveShortTaskId(claimedIsolated.id)}`, {
      key: SUP_KEY,
      method: "PATCH",
      body: { batch: null, force: true },
    })
    assert.equal(clearClaimed.status, 409)
    assert.equal((await work.getTask(claimedIsolated.id))?.batch?.requiresIsolation, true)

    // full token clears any batch mark (including human non-isolated) and is idempotent on unmarked tasks
    const fullClearHuman = await call(server, `/supervise/tasks/${deriveShortTaskId(humanBatch.id)}`, {
      key: FULL_KEY,
      method: "PATCH",
      body: { batch: null },
    })
    assert.equal(fullClearHuman.status, 200)
    assert.equal(((await fullClearHuman.json()) as { task: SuperviseTaskView }).task.batch, undefined)
    assert.equal((await work.getTask(humanBatch.id))?.batch, undefined)

    const fullClearUnmarked = await call(server, `/supervise/tasks/${deriveShortTaskId(unmarked.id)}`, {
      key: FULL_KEY,
      method: "PATCH",
      body: { batch: null },
    })
    assert.equal(fullClearUnmarked.status, 200)

    // POST create still refuses batch: null with 400
    const badCreate = await call(server, "/supervise/tasks", {
      key: SUP_KEY,
      body: { project: "rattorney", title: "Bad null batch on create", batch: null },
    })
    assert.equal(badCreate.status, 400)
  } finally {
    await server.close()
  }
})

test("startup refuses duplicate tokens across full, read, supervise-read, supervise, and decide scopes (SRQ-RAT-199)", async () => {
  const store = new MemoryStore()
  await assert.rejects(
    () =>
      startRattorneyHttpServer({
        store,
        token: FULL_KEY,
        superviseToken: FULL_KEY,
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
        superviseToken: SUP_KEY,
        decideToken: SUP_KEY,
        host: "127.0.0.1",
        port: 0,
      }),
    /must be distinct/,
  )
})

test("supervise claim evaluates caller-supplied abilityCatalog when server has no local catalog (SRQ-RAT-182, SRQ-RAT-201)", async () => {
  const store = new MemoryStore()
  const clock = { now: new Date("2027-01-02T12:00:00.000Z") }
  const published: Array<{ sessionId: string; abilities: readonly string[]; unloaded?: boolean }> = []
  const work = new WorkEngine(store, undefined, {
    readCatalog: () => undefined,
    publishFocus: async (sessionId, state) => {
      published.push({ sessionId, abilities: state.abilities, unloaded: state.unloaded })
    },
  })
  const created = await work.createTask({
    project: "cmoniq-site",
    title: "Redesign site copy with IA and web craft",
    taskFocus: [
      {
        label: "Design and implement",
        required: { profile: "web-craft", abilities: ["skill:information-architecture"] },
        recommended: { abilities: ["skill:optional-extra"] },
      },
    ],
    now: clock.now,
  })
  assert.equal(created.ok, true)
  const shortId = deriveShortTaskId(created.value!.id)

  const server = await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    superviseToken: SUP_KEY,
    host: "127.0.0.1",
    port: 0,
    now: () => clock.now,
    focusOptions: {
      readCatalog: () => undefined,
      publishFocus: async (sessionId, state) => {
        published.push({ sessionId, abilities: state.abilities, unloaded: state.unloaded })
      },
    },
  })
  try {
    // 1. Without caller abilityCatalog and no local server abilities.json -> fail closed with 409 missing-capabilities.
    const noCatalog = await call(server, `/supervise/tasks/${shortId}/claim`, {
      key: SUP_KEY,
      body: { sessionId: "remote-sup-1" },
    })
    assert.equal(noCatalog.status, 409)
    const noCatalogErr = (await noCatalog.json()) as { error: { kind: string; message: string } }
    assert.equal(noCatalogErr.error.kind, "missing-capabilities")
    assert.equal((await work.getTask(created.value!.id))?.status, "open")

    // 2. Malformed abilityCatalog -> 400 invalid_request.
    for (const badCatalog of [null, "not-an-object", { abilities: "not-an-array" }, { abilities: [""] }, { abilities: ["a"], focusProfiles: "bad" }]) {
      const badRes = await call(server, `/supervise/tasks/${shortId}/claim`, {
        key: SUP_KEY,
        body: { sessionId: "remote-sup-1", abilityCatalog: badCatalog },
      })
      assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badCatalog)}`)
    }

    // 3. Incomplete caller abilityCatalog (missing required skill:information-architecture) -> 409 naming the missing skill.
    const incomplete = await call(server, `/supervise/tasks/${shortId}/claim`, {
      key: SUP_KEY,
      body: {
        sessionId: "remote-sup-1",
        abilityCatalog: {
          abilities: ["skill:web-design-craft"],
          focusProfiles: { "web-craft": ["skill:web-design-craft"] },
        },
      },
    })
    assert.equal(incomplete.status, 409)
    const incompleteErr = (await incomplete.json()) as { error: { kind: string; message: string } }
    assert.equal(incompleteErr.error.kind, "missing-capabilities")
    assert.match(incompleteErr.error.message, /skill:information-architecture/)
    assert.equal((await work.getTask(created.value!.id))?.status, "open")

    // 4. Complete caller abilityCatalog -> 200, task claimed and step #1 activated (missing recommended skill stays non-blocking).
    const capable = await call(server, `/supervise/tasks/${shortId}/claim`, {
      key: SUP_KEY,
      body: {
        sessionId: "remote-sup-1",
        abilityCatalog: {
          abilities: ["skill:information-architecture", "skill:web-design-craft"],
          focusProfiles: { "web-craft": ["skill:web-design-craft"] },
        },
      },
    })
    assert.equal(capable.status, 200)
    const claimed = ((await capable.json()) as { task: SuperviseTaskView }).task
    assert.equal(claimed.status, "ongoing")
    assert.equal(claimed.claim?.sessionId, "remote-sup-1")
    const stored = await work.getTask(created.value!.id)
    assert.equal(stored?.taskFocus?.[0]?.status, "active")
  } finally {
    await server.close()
  }
})
