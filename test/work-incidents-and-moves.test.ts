import { AT } from "./work-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { ConflictError, CouchDBStore, deriveShortTaskId, handleRattorneyMcpRequest, isTaskReady, type JsonRpcResponse, MemoryStore, type OpenRemediationTaskWarning, type RattorneyMcpDeps, RequestContractEngine, SchemaVersionError, WorkEngine } from "../src/index.js"
import { startCouchdbFixture } from "./couchdb-fixture.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

// --- work-incidents-and-moves.test.ts ---
{
test("an incident is stored, linked to its remediation task and resolved", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const created = await engine.createIncident({
    id: "inc:2026-11-27-cold-build-oom",
    title: "Cold build OOM",
    project: "board",
    severity: "high",
    evidence: "the build died at 4 GB",
    requirements: [{ project: "board", ucs: ["UC-003"] }],
  })
  assert.equal(created.ok, true)

  const read = await engine.getIncident("inc:2026-11-27-cold-build-oom")
  assert.equal(read?.severity, "high")
  assert.equal(read?.status, "open")
  assert.equal(read?.project, "board")
  assert.equal(read?.requirements?.[0].ucs?.[0], "UC-003")
  assert.deepEqual(read?.remediationTaskIds, [])

  const linked = await engine.linkIncidentTask("inc:2026-11-27-cold-build-oom", "task:fix")
  assert.equal(linked.ok, true)
  assert.deepEqual(linked.value?.remediationTaskIds, ["task:fix"])

  // The link is added once.
  const again = await engine.linkIncidentTask("inc:2026-11-27-cold-build-oom", "task:fix")
  assert.deepEqual(again.value?.remediationTaskIds, ["task:fix"])

  const resolved = await engine.resolveIncident({
    incidentId: "inc:2026-11-27-cold-build-oom",
    rootCause: "the docker memory limit",
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.value?.status, "resolved")
  assert.equal(resolved.value?.rootCause, "the docker memory limit")
  assert.equal(typeof resolved.value?.resolvedAt, "string")

  // The incidents are listed by project.
  const listed = await engine.listIncidents({ project: "board" })
  assert.deepEqual(listed.map((i) => i.id), ["inc:2026-11-27-cold-build-oom"])
})

test("a task that waits for a missing predecessor is never ready", () => {
  const task = {
    id: "task:x",
    schemaVersion: 1,
    type: "task" as const,
    title: "X",
    status: "open" as const,
    project: "p",
    blockedBy: ["task:missing"],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-11-27T10:00:00.000Z",
    updatedAt: "2026-11-27T10:00:00.000Z",
  }
  assert.equal(isTaskReady(task, new Map(), AT.getTime()), false)
})

test("a task is closed through closeTask, not through updateTask", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:t",
    title: "T",
    project: "p",
    verification: [{ check: "tests pass" }],
  })

  // updateTask would close the task without the checklist gate.
  const bypass = await engine.updateTask("task:t", { status: "resolved" })
  assert.equal(bypass.ok, false)
  assert.equal(bypass.reason, "invalid-target")
  const read = await engine.getTask("task:t")
  assert.equal(read?.status, "open")
})

test("a task moves to another project and to another chain", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:t",
    title: "T",
    project: "rattorney",
    chain: "rattorney-tasks-incidents",
  })

  const moved = await engine.updateTask("task:t", {
    project: "simon_ide",
    chain: "harness-requirements",
  })
  assert.equal(moved.ok, true)
  assert.equal(moved.value?.project, "simon_ide")
  assert.equal(moved.value?.chain, "harness-requirements")

  // The task of the new project is the one the queues of that project show.
  const listed = await engine.listTasks({ project: "simon_ide" })
  assert.deepEqual(
    listed.map((task) => task.id),
    ["task:t"],
  )
})

test("a chain is cleared by null, and an empty chain is refused", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:t",
    title: "T",
    project: "p",
    chain: "a-chain",
  })

  const cleared = await engine.updateTask("task:t", { chain: null })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value?.chain, undefined)
  assert.equal((await engine.getTask("task:t"))?.chain, undefined)

  // Clearing the chain has one way: an empty text is a mistake, not a second way to clear.
  const empty = await engine.updateTask("task:t", { chain: "  " })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, "invalid-target")
  assert.match(empty.detail ?? "", /null/)
})

test("an empty project is refused, and the task keeps its project", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "rattorney" })

  const empty = await engine.updateTask("task:t", { project: "   " })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, "invalid-target")
  assert.match(empty.detail ?? "", /project/)
  assert.equal((await engine.getTask("task:t"))?.project, "rattorney")

  // A project with spaces around it is the project it names.
  const spaced = await engine.updateTask("task:t", { project: " simon_ide " })
  assert.equal(spaced.ok, true)
  assert.equal(spaced.value?.project, "simon_ide")
})

test("a closed task keeps its resolution", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })

  const closed = await engine.closeTask({ taskId: "task:t" })
  assert.equal(closed.ok, true)
  assert.equal(closed.value?.resolution, "completed")

  // The same closing again is idempotent.
  const again = await engine.closeTask({ taskId: "task:t" })
  assert.equal(again.ok, true)

  // A different resolution would rewrite the history of the task.
  const other = await engine.closeTask({ taskId: "task:t", resolution: "declined" })
  assert.equal(other.ok, false)
  assert.equal(other.reason, "closed")
  const read = await engine.getTask("task:t")
  assert.equal(read?.status, "resolved")
  assert.equal(read?.resolution, "completed")
})

test("a task of a newer schema version is refused by the store", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)
  const created = await engine.createTask({ id: "task:t", title: "T", project: "p" })
  assert.equal(created.ok, true)

  const future = { ...created.value!, schemaVersion: 2 }
  await assert.rejects(() => store.putTask(future), SchemaVersionError)
})

test("the CouchDB store persists tasks and incidents like the memory store", async (t) => {
  const fixture = await startCouchdbFixture()
  if (!fixture) {
    t.skip("docker is not available - the test brings its own CouchDB")
    return
  }
  const suffix = randomBytes(4).toString("hex")
  const store = new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb: `rattorney_test_work_req_${suffix}`,
    approvalsDb: `rattorney_test_work_app_${suffix}`,
    tasksDb: `rattorney_test_work_tasks_${suffix}`,
    incidentsDb: `rattorney_test_work_incidents_${suffix}`,
    memoriesDb: `rattorney_test_work_memories_${suffix}`,
    workersDb: `rattorney_test_work_workers_${suffix}`,
    timeoutMs: 5000,
  })

  t.after(async () => {
    // The databases go first: the container leaves with them.
    await store.destroyDatabases()
    fixture.stop()
  })
  await store.init()

  const engine = new WorkEngine(store)
  const created = await engine.createTask({
    id: "task:couch",
    title: "Couch",
    project: "rattorney",
    requirements: [{ project: "rattorney", srqs: ["SRQ-RAT-009"] }],
  })
  assert.equal(created.ok, true)

  const read = await engine.getTask("task:couch")
  assert.equal(read?.requirements?.[0].srqs?.[0], "SRQ-RAT-009")

  // A guarded write with a stale revision is refused.
  const snapshot = await store.getTask("task:couch")
  assert.ok(snapshot)
  await store.putTaskIfMatch({ ...snapshot.value, title: "winner" }, snapshot.rev)
  await assert.rejects(
    () => store.putTaskIfMatch({ ...snapshot.value, title: "loser" }, snapshot.rev),
    ConflictError,
  )

  // The claim of a task survives the round trip.
  const claim = await engine.claimTask({ taskId: "task:couch", sessionId: "ses_couch" })
  assert.equal(claim.ok, true)
  const afterClaim = await engine.getTask("task:couch")
  assert.equal(afterClaim?.status, "ongoing")
  assert.equal(afterClaim?.claim?.attempt, 1)

  const incident = await engine.createIncident({
    id: "inc:couch",
    title: "Couch incident",
    project: "rattorney",
    severity: "critical",
  })
  assert.equal(incident.ok, true)
  const readIncident = await engine.getIncident("inc:couch")
  assert.equal(readIncident?.title, "Couch incident")
  assert.equal(readIncident?.severity, "critical")
})
}

// --- incident-open-task-warnings.test.ts ---
{
async function callMcp(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  assert.equal(res.error, undefined, res.error?.message)
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

test("WorkEngine warns when resolving an incident with open, ongoing, or blocked remediation tasks", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const openTask = (await engine.createTask({ title: "Open repair", project: "rattorney" })).value!
  const ongoingTask = (await engine.createTask({ title: "Ongoing repair", project: "rattorney" })).value!
  await engine.claimTask({ taskId: ongoingTask.id, sessionId: "ses_inc" })
  const blockedTask = (await engine.createTask({ title: "Blocked repair", project: "rattorney" })).value!
  await engine.updateTask(blockedTask.id, { status: "blocked" })
  const backlogTask = (
    await engine.createTask({ title: "Backlog follow-up", project: "rattorney", status: "backlog" })
  ).value!
  const doneTask = (await engine.createTask({ title: "Done repair", project: "rattorney" })).value!
  await engine.closeTask({ taskId: doneTask.id, resolution: "completed" })

  const incident = (
    await engine.createIncident({
      title: "Zombie task incident",
      project: "rattorney",
      remediationTaskIds: [
        openTask.id,
        ongoingTask.id,
        blockedTask.id,
        backlogTask.id,
        doneTask.id,
        "task:missing-id",
      ],
    })
  ).value!

  // Non-terminal update does not warn.
  const investigating = await engine.updateIncident(incident.id, { status: "investigating" })
  assert.equal(investigating.ok, true)
  assert.equal(investigating.warning, undefined)
  assert.equal(investigating.openRemediationTasks, undefined)

  // Resolving surfaces only open, ongoing, and blocked remediation tasks.
  const resolved = await engine.resolveIncident({
    incidentId: incident.id,
    rootCause: "fixed directly",
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.value?.status, "resolved")
  assert.equal(resolved.openRemediationTasks?.length, 3)

  const openShort = deriveShortTaskId(openTask.id)
  const ongoingShort = deriveShortTaskId(ongoingTask.id)
  const blockedShort = deriveShortTaskId(blockedTask.id)
  assert.deepEqual(
    resolved.openRemediationTasks?.map((item) => ({ shortId: item.shortId, status: item.status })),
    [
      { shortId: openShort, status: "open" },
      { shortId: ongoingShort, status: "ongoing" },
      { shortId: blockedShort, status: "blocked" },
    ],
  )
  assert.match(resolved.warning ?? "", new RegExp(openShort))
  assert.match(resolved.warning ?? "", new RegExp(ongoingShort))
  assert.match(resolved.warning ?? "", new RegExp(blockedShort))
  assert.match(resolved.warning ?? "", /\[open\]/)
  assert.match(resolved.warning ?? "", /\[ongoing\]/)
  assert.match(resolved.warning ?? "", /\[blocked\]/)
  assert.match(resolved.warning ?? "", new RegExp(`rattorney task close ${openShort}`))
  assert.match(resolved.warning ?? "", /close_task/)
})

test("CLI incident update warns on stdout JSON and stderr when resolving with open remediation tasks", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const openTask = (await engine.createTask({ title: "Verify CLI fix", project: "rattorney" })).value!
  const blockedTask = (await engine.createTask({ title: "Unblock pipeline", project: "rattorney" })).value!
  await engine.updateTask(blockedTask.id, { status: "blocked" })
  const incident = (
    await engine.createIncident({
      title: "CLI silent resolve",
      project: "rattorney",
      remediationTaskIds: [blockedTask.id],
    })
  ).value!

  // Combined --link-task and --status resolved surfaces both the existing and newly linked tasks.
  const run = await runCliCapture(
    ["incident", "update", incident.id, "--link-task", openTask.id, "--status", "resolved"],
    store,
  )
  assert.equal(run.code, 0, run.err)

  const parsed = parseMarkedJson(run.out) as {
    status: string
    openRemediationTasks?: OpenRemediationTaskWarning[]
    warning?: string
  }
  assert.equal(parsed.status, "resolved")
  assert.equal(parsed.openRemediationTasks?.length, 2)

  const blockedShort = deriveShortTaskId(blockedTask.id)
  const openShort = deriveShortTaskId(openTask.id)
  assert.deepEqual(
    parsed.openRemediationTasks?.map((item) => item.shortId),
    [blockedShort, openShort],
  )
  assert.match(parsed.warning ?? "", new RegExp(`rattorney task close ${blockedShort}`))
  assert.match(parsed.warning ?? "", new RegExp(`rattorney task close ${openShort}`))
  assert.match(run.err, /WARNING:/)
  assert.match(run.err, new RegExp(blockedShort))
  assert.match(run.err, new RegExp(openShort))
  assert.match(run.err, /close_task/)

  // Closing both tasks and resolving again emits no warning.
  await engine.closeTask({ taskId: openTask.id })
  await engine.closeTask({ taskId: blockedTask.id })
  const clean = await runCliCapture(
    ["incident", "update", incident.id, "--status", "resolved"],
    store,
  )
  assert.equal(clean.code, 0, clean.err)
  const cleanParsed = parseMarkedJson(clean.out) as Record<string, unknown>
  assert.equal(cleanParsed.openRemediationTasks, undefined)
  assert.equal(cleanParsed.warning, undefined)
  assert.equal(clean.err.includes("WARNING:"), false)
})

test("MCP update_incident warns with shortId, status, and close way-out when resolving with open linked tasks", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_inc_warn",
    warn: () => {},
  }

  const ongoingTask = (await work.createTask({ title: "Patch reqflect CLI", project: "reqflect" })).value!
  await work.claimTask({ taskId: ongoingTask.id, sessionId: "ses_other" })
  const shortId = deriveShortTaskId(ongoingTask.id)

  const opened = parseMarkedJson(
    await callMcp(deps, "report_incident", {
      title: "reqflect publish regression",
      project: "reqflect",
      severity: "high",
    }),
  ) as { id: string }

  // Updating to investigating with a short task id link does not warn.
  const invText = await callMcp(deps, "update_incident", {
    id: opened.id,
    status: "investigating",
    linkTask: shortId,
  })
  const invJson = parseMarkedJson(invText) as Record<string, unknown>
  assert.equal(invJson.openRemediationTasks, undefined)
  assert.equal(invJson.warning, undefined)

  // Resolving warns with structured openRemediationTasks and readable way-out text.
  const resText = await callMcp(deps, "update_incident", {
    id: opened.id,
    status: "resolved",
    rootCause: "fixed in 0.2.1",
  })
  const resJson = parseMarkedJson(resText) as {
    status: string
    openRemediationTasks?: OpenRemediationTaskWarning[]
    warning?: string
  }
  assert.equal(resJson.status, "resolved")
  assert.equal(resJson.openRemediationTasks?.length, 1)
  assert.equal(resJson.openRemediationTasks?.[0].shortId, shortId)
  assert.equal(resJson.openRemediationTasks?.[0].status, "ongoing")
  assert.equal(resJson.openRemediationTasks?.[0].wayOut, `rattorney task close ${shortId}`)
  assert.match(resJson.warning ?? "", new RegExp(shortId))
  assert.match(resJson.warning ?? "", /\[ongoing\]/)
  assert.match(resJson.warning ?? "", /Patch reqflect CLI/)
  assert.match(resJson.warning ?? "", new RegExp(`rattorney task close ${shortId}`))
  assert.match(resJson.warning ?? "", /close_task/)
})
}

// --- verification-rename.test.ts ---
{
/**
 * Proves verification check renaming across WorkEngine (all validation & fencing rules)
 * plus CLI and MCP surface wiring.
 */

async function taskWithChecks(store: MemoryStore): Promise<string> {
  const work = new WorkEngine(store)
  const created = await work.createTask({
    title: "A task with two checks",
    project: "demo",
    body: "The body of the task.",
    verification: [{ check: "the first check" }, { check: "the second check" }],
  })
  assert.ok(created.value, created.detail)
  await work.updateVerification({
    taskId: created.value.id,
    index: 2,
    status: "passed",
    comment: "the evidence of the second check",
  })
  await work.addTaskNote({ taskId: created.value.id, text: "a note of the task" })
  return created.value.id
}

async function storedTask(store: MemoryStore, taskId: string) {
  const task = (await store.getTask(taskId))?.value
  assert.ok(task, `task ${taskId} is in the store`)
  return task
}

test("WorkEngine renames checks by index or text, preserving status/comment/body/notes, and refuses invalid or fenced renames", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const work = new WorkEngine(store)

  // Rename by 1-based index preserves status, comment, other checks, body, and notes.
  const byIndex = await work.renameVerification({ taskId, index: 2, newCheck: "the renamed check" })
  assert.equal(byIndex.ok, true, byIndex.detail)
  assert.equal(byIndex.value?.verification[1].check, "the renamed check")
  assert.equal(byIndex.value?.verification[1].status, "passed")
  assert.equal(byIndex.value?.verification[1].comment, "the evidence of the second check")
  assert.equal(byIndex.value?.verification[0].check, "the first check")
  assert.equal(byIndex.value?.body, "The body of the task.")
  assert.equal(byIndex.value?.notes.length, 1)

  // Rename by exact text.
  const byText = await work.renameVerification({
    taskId,
    check: "the first check",
    newCheck: "the first check, corrected",
  })
  assert.equal(byText.ok, true, byText.detail)
  assert.equal((await storedTask(store, taskId)).verification[0].check, "the first check, corrected")

  // Duplicate target text, empty text, and missing task are refused without mutation.
  const dup = await work.renameVerification({ taskId, index: 1, newCheck: "the renamed check" })
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, "invalid-target")

  const empty = await work.renameVerification({ taskId, index: 1, newCheck: "   " })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, "invalid-target")

  const missing = await work.renameVerification({ taskId: "task:there-is-no-such-task", index: 1, newCheck: "x" })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, "not-found")

  // Fenced claim: expired/replaced session and stale attempt are both refused.
  const first = new Date("2026-12-01T10:00:00.000Z")
  const later = new Date("2026-12-01T11:00:00.000Z")
  await work.claimTask({ taskId, sessionId: "ses_first", now: first })
  await work.claimTask({ taskId, sessionId: "ses_second", now: later })

  const other = await work.renameVerification({ taskId, index: 1, newCheck: "a new text", sessionId: "ses_first", attempt: 1, now: later })
  assert.equal(other.ok, false)
  assert.equal(other.reason, "fenced")

  const stale = await work.renameVerification({ taskId, index: 1, newCheck: "a new text", sessionId: "ses_second", attempt: 1, now: later })
  assert.equal(stale.ok, false)
  assert.equal(stale.reason, "fenced")
  assert.equal((await storedTask(store, taskId)).verification[0].check, "the first check, corrected")
})

test("CLI task rename-check wires index/text flags, rejects both-or-neither, and surfaces engine refusals", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const renamed = await runCliCapture(
    ["task", "rename-check", taskId, "--index", "2", "--new-check", "the renamed check", "--session", "ses_cli"],
    store,
  )
  assert.equal(renamed.code, 0, renamed.err)
  assert.match(renamed.out, /"total": 2/)
  const afterIndex = await storedTask(store, taskId)
  assert.equal(afterIndex.verification[1].check, "the renamed check")
  assert.equal(afterIndex.verification[1].status, "passed")
  assert.equal(afterIndex.verification[1].comment, "the evidence of the second check")

  const byText = await runCliCapture(
    ["task", "rename-check", taskId, "--check", "the first check", "--new-check", "the first check, corrected", "--session", "ses_cli"],
    store,
  )
  assert.equal(byText.code, 0, byText.err)
  assert.equal((await storedTask(store, taskId)).verification[0].check, "the first check, corrected")

  // CLI-only argument XOR validation (both or neither -> exit 2).
  const both = await runCliCapture(
    ["task", "rename-check", taskId, "--index", "1", "--check", "the first check, corrected", "--new-check", "x", "--session", "ses_cli"],
    store,
  )
  assert.equal(both.code, 2, both.out)

  const neither = await runCliCapture(["task", "rename-check", taskId, "--new-check", "x", "--session", "ses_cli"], store)
  assert.equal(neither.code, 2, neither.out)

  // Engine refusal propagates as exit 1 with message.
  const refused = await runCliCapture(
    ["task", "rename-check", taskId, "--index", "1", "--new-check", "the renamed check", "--session", "ses_cli"],
    store,
  )
  assert.equal(refused.code, 1, refused.out)
  assert.match(refused.err, /the renamed check/)
})

test("MCP update_task renames a verification check while keeping status and comment", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mcp_work",
    warn: () => {},
  }

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "update_task", arguments: { id: taskId, verification: { index: 2, newCheck: "the renamed check" } } },
    },
    deps,
  )
  assert.ok(res)
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  assert.doesNotMatch(result.content?.[0]?.text ?? "", /could not be updated/)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[1].check, "the renamed check")
  assert.equal(task.verification[1].status, "passed")
  assert.equal(task.verification[1].comment, "the evidence of the second check")
})
}
