import { AT } from "./work-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import {
  CouchDBStore,
  ConflictError,
  MemoryStore,
  SchemaVersionError,
  WorkEngine,
  isTaskReady,
} from "../src/index.js"
import { startCouchdbFixture } from "./couchdb-fixture.js"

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
