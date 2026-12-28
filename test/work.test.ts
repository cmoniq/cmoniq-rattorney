import { AT, MINUTE, racingStore } from "./work-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { DEFAULT_LEASE_MS, handleRattorneyMcpRequest, type JsonRpcResponse, makeIncidentId, makeTaskId, MemoryStore, type RattorneyMcpDeps, RequestContractEngine, type Store, WorkEngine } from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

// --- work.test.ts ---
{
test("a task round-trips with its project, requirements and checklist", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const created = await engine.createTask({
    id: "task:2026-11-27-store-and-core-engine",
    title: "Store and core engine",
    project: "rattorney",
    body: "## Plan\n- store\n- engine",
    chain: "rattorney-tasks-incidents",
    requirements: [{ project: "rattorney", ucs: ["UC-RAT-003"], srqs: ["SRQ-RAT-009", "SRQ-RAT-012"] }],
    verification: [{ check: "npm run typecheck passes" }, { check: "npm test passes" }],
  })
  assert.equal(created.ok, true)

  const read = await engine.getTask("task:2026-11-27-store-and-core-engine")
  assert.equal(read?.project, "rattorney")
  assert.equal(read?.chain, "rattorney-tasks-incidents")
  assert.equal(read?.requirements?.[0].ucs?.[0], "UC-RAT-003")
  assert.deepEqual(read?.requirements?.[0].srqs, ["SRQ-RAT-009", "SRQ-RAT-012"])
  assert.equal(read?.status, "open")
  assert.deepEqual(read?.blockedBy, [])
  assert.deepEqual(read?.notes, [])
  assert.equal(read?.verification.length, 2)
  assert.equal(read?.verification[0].status, "pending")
  assert.equal(read?.schemaVersion, 1)
  assert.equal(read?.type, "task")

  // The store holds the same document and a revision that guards the next write.
  const stored = await store.getTask("task:2026-11-27-store-and-core-engine")
  assert.equal(stored?.value.title, "Store and core engine")
  assert.equal(typeof stored?.rev, "string")

  // A second task with the same id is refused.
  const again = await engine.createTask({
    id: "task:2026-11-27-store-and-core-engine",
    title: "Store and core engine",
    project: "rattorney",
  })
  assert.equal(again.ok, false)
  assert.equal(again.conflict, true)

  // The ids follow the documented shape.
  assert.equal(
    makeTaskId(new Date("2026-12-08T22:41:07.118Z"), "Add a check"),
    "task:2026-12-08T22-41-07-118Z-add-a-check",
  )
  assert.equal(makeIncidentId("2026-11-27", "cold build OOM"), "inc:2026-11-27-cold-build-oom")
})

test("a linear chain releases one task at a time", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p", blockedBy: ["task:a"] })
  await engine.createTask({ id: "task:c", title: "C", project: "p", blockedBy: ["task:b"] })

  const ready = await engine.listReadyTasks({ project: "p" })
  assert.deepEqual(ready.map((t) => t.id), ["task:a"])

  await engine.closeTask({ taskId: "task:a" })
  const afterA = await engine.listReadyTasks({ project: "p" })
  assert.deepEqual(afterA.map((t) => t.id), ["task:b"])

  await engine.closeTask({ taskId: "task:b" })
  const afterB = await engine.listReadyTasks({ project: "p" })
  assert.deepEqual(afterB.map((t) => t.id), ["task:c"])
})

test("a fan-in task waits for every predecessor", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p" })
  await engine.createTask({ id: "task:c", title: "C", project: "p", blockedBy: ["task:a", "task:b"] })

  assert.deepEqual((await engine.listReadyTasks({ project: "p" })).map((t) => t.id), ["task:a", "task:b"])

  await engine.closeTask({ taskId: "task:a" })
  assert.deepEqual((await engine.listReadyTasks({ project: "p" })).map((t) => t.id), ["task:b"])

  await engine.closeTask({ taskId: "task:b" })
  assert.deepEqual((await engine.listReadyTasks({ project: "p" })).map((t) => t.id), ["task:c"])
})

test("a cycle and a self-dependency are refused", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p", blockedBy: ["task:a"] })

  const selfDependency = await engine.createTask({
    id: "task:self",
    title: "Self",
    project: "p",
    blockedBy: ["task:self"],
  })
  assert.equal(selfDependency.ok, false)
  assert.equal(selfDependency.reason, "blocked")
  assert.match(selfDependency.detail ?? "", /cycle/)

  const cycle = await engine.updateTask("task:a", { blockedBy: ["task:b"] })
  assert.equal(cycle.ok, false)
  assert.equal(cycle.reason, "blocked")
  assert.match(cycle.detail ?? "", /task:a -> task:b -> task:a/)
})

test("a claim carries a lease and a fencing attempt", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })

  const claim = await engine.claimTask({
    taskId: "task:t",
    sessionId: "ses_a",
    worktree: "/wt/a",
    branch: "feature/a",
    now: AT,
  })
  assert.equal(claim.ok, true)
  assert.equal(claim.value?.status, "ongoing")
  assert.equal(claim.value?.claim?.sessionId, "ses_a")
  assert.equal(claim.value?.claim?.attempt, 1)
  assert.equal(claim.value?.claim?.worktree, "/wt/a")
  assert.equal(claim.value?.claim?.branch, "feature/a")
  assert.equal(claim.value?.claim?.claimedAt, AT.toISOString())
  assert.equal(claim.value?.claim?.leaseExpiresAt, new Date(AT.getTime() + DEFAULT_LEASE_MS).toISOString())

  // Another session is refused while the lease is alive.
  const refused = await engine.claimTask({
    taskId: "task:t",
    sessionId: "ses_b",
    now: new Date(AT.getTime() + MINUTE),
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, "leased")

  // The same session renews the lease without a new attempt.
  const renewed = await engine.claimTask({
    taskId: "task:t",
    sessionId: "ses_a",
    now: new Date(AT.getTime() + MINUTE),
  })
  assert.equal(renewed.ok, true)
  assert.equal(renewed.value?.claim?.attempt, 1)
  assert.equal(
    renewed.value?.claim?.leaseExpiresAt,
    new Date(AT.getTime() + MINUTE + DEFAULT_LEASE_MS).toISOString(),
  )
})

test("an expired lease is reclaimed lazily with a higher attempt", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })

  const afterExpiry = new Date(AT.getTime() + DEFAULT_LEASE_MS + 1000)
  // The lease ran out: nobody holds the task, so it is up for a new claim.
  const ready = await engine.listReadyTasks({ project: "p", now: afterExpiry })
  assert.deepEqual(ready.map((t) => t.id), ["task:t"])

  const reclaimed = await engine.claimTask({ taskId: "task:t", sessionId: "ses_b", now: afterExpiry })
  assert.equal(reclaimed.ok, true)
  assert.equal(reclaimed.value?.claim?.attempt, 2)
  assert.equal(reclaimed.value?.claim?.sessionId, "ses_b")

  // The new claim holds the task - it is not ready any more.
  const afterClaim = await engine.listReadyTasks({ project: "p", now: afterExpiry })
  assert.deepEqual(afterClaim.map((t) => t.id), [])
})

test("two sessions racing for one claim: the loser sees a conflict", async () => {
  const inner = new MemoryStore()
  await new WorkEngine(inner).createTask({ id: "task:race", title: "Race", project: "p" })

  // A competing writer lands between the engine's read and its guarded write.
  const racing = racingStore(inner, async () => {
    const snapshot = await inner.getTask("task:race")
    assert.ok(snapshot)
    await inner.putTaskIfMatch({ ...snapshot.value, title: "competing writer" }, snapshot.rev)
  })
  const result = await new WorkEngine(racing).claimTask({ taskId: "task:race", sessionId: "ses_b" })
  assert.equal(result.ok, false)
  assert.equal(result.conflict, true)
  assert.equal(result.reason, "conflict")

  // The competing write is the one that landed.
  const stored = await inner.getTask("task:race")
  assert.equal(stored?.value.title, "competing writer")
})

test("a zombie write with an old attempt is refused", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })

  const afterExpiry = new Date(AT.getTime() + DEFAULT_LEASE_MS + 1000)
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_b", now: afterExpiry })

  const zombie = await engine.updateTask(
    "task:t",
    { body: "stale" },
    { sessionId: "ses_a", attempt: 1, now: afterExpiry },
  )
  assert.equal(zombie.ok, false)
  assert.equal(zombie.reason, "fenced")

  // The same session with the stale token is fenced as well.
  const staleToken = await engine.updateTask(
    "task:t",
    { body: "stale" },
    { sessionId: "ses_b", attempt: 1, now: afterExpiry },
  )
  assert.equal(staleToken.ok, false)
  assert.equal(staleToken.reason, "fenced")

  // The holder of the claim writes.
  const current = await engine.updateTask(
    "task:t",
    { body: "fresh" },
    { sessionId: "ses_b", attempt: 2, now: afterExpiry },
  )
  assert.equal(current.ok, true)
  assert.equal(current.value?.body, "fresh")
})

test("a task is released, and the fencing token survives the release", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })

  const foreign = await engine.releaseTask({ taskId: "task:t", sessionId: "ses_b", now: AT })
  assert.equal(foreign.ok, false)
  assert.equal(foreign.reason, "fenced")

  const forced = await engine.releaseTask({ taskId: "task:t", sessionId: "ses_b", force: true, now: AT })
  assert.equal(forced.ok, true)
  assert.equal(forced.value?.status, "open")

  const claimedAgain = await engine.claimTask({ taskId: "task:t", sessionId: "ses_c", now: AT })
  assert.equal(claimedAgain.ok, true)
  assert.equal(claimedAgain.value?.claim?.attempt, 2)
})

test("the checklist is addressed by index and by check text", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:v",
    title: "V",
    project: "p",
    verification: [{ check: "typecheck passes" }, { check: "tests pass" }],
  })

  const byIndex = await engine.updateVerification({ taskId: "task:v", index: 1, status: "passed" })
  assert.equal(byIndex.ok, true)
  assert.equal(byIndex.value?.verification[0].status, "passed")
  assert.equal(typeof byIndex.value?.verification[0].updatedAt, "string")

  const byText = await engine.updateVerification({
    taskId: "task:v",
    check: "tests pass",
    status: "failed",
    comment: "3 failures",
  })
  assert.equal(byText.ok, true)
  assert.equal(byText.value?.verification[1].status, "failed")
  assert.equal(byText.value?.verification[1].comment, "3 failures")
  assert.equal(byText.value?.verification[0].status, "passed")

  const unknown = await engine.updateVerification({ taskId: "task:v", check: "nope", status: "passed" })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.reason, "not-found")

  const outOfRange = await engine.updateVerification({ taskId: "task:v", index: 7, status: "passed" })
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.reason, "not-found")
})

test("the notes of a task are append-only", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:n", title: "N", project: "p" })

  await engine.addTaskNote({ taskId: "task:n", text: "first", kind: "info" })
  const second = await engine.addTaskNote({ taskId: "task:n", text: "second", kind: "handoff" })

  assert.equal(second.value?.notes.length, 2)
  assert.equal(second.value?.notes[0].text, "first")
  assert.equal(second.value?.notes[0].kind, "info")
  assert.equal(second.value?.notes[1].text, "second")
  assert.equal(second.value?.notes[1].kind, "handoff")
  assert.equal(typeof second.value?.notes[0].at, "string")
})

test("closing a task refuses a pending or failed check unless it is forced", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:c",
    title: "C",
    project: "p",
    verification: [{ check: "tests pass" }, { check: "docs updated" }],
  })

  const refused = await engine.closeTask({ taskId: "task:c" })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, "verification-incomplete")
  assert.equal(refused.blocking?.length, 2)
  assert.equal(refused.blocking?.[0].index, 1)
  assert.equal(refused.blocking?.[0].check, "tests pass")

  await engine.updateVerification({ taskId: "task:c", index: 1, status: "passed" })
  await engine.updateVerification({ taskId: "task:c", index: 2, status: "failed" })

  const stillRefused = await engine.closeTask({ taskId: "task:c" })
  assert.equal(stillRefused.ok, false)
  assert.equal(stillRefused.blocking?.length, 1)
  assert.equal(stillRefused.blocking?.[0].check, "docs updated")

  const forced = await engine.closeTask({ taskId: "task:c", force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.value?.status, "resolved")
  assert.equal(forced.value?.resolution, "completed")
  assert.equal(typeof forced.value?.closedAt, "string")

  // A declined task skips the checklist gate.
  await engine.createTask({
    id: "task:d",
    title: "D",
    project: "p",
    verification: [{ check: "tests pass" }],
  })
  const declined = await engine.closeTask({ taskId: "task:d", resolution: "declined" })
  assert.equal(declined.ok, true)
  assert.equal(declined.value?.status, "declined")
  assert.equal(declined.value?.resolution, "declined")
})

test("a closed or declined task cannot be claimed", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:t", title: "T", project: "p" })
  await engine.closeTask({ taskId: "task:t" })

  const claim = await engine.claimTask({ taskId: "task:t", sessionId: "ses_a", now: AT })
  assert.equal(claim.ok, false)
  assert.equal(claim.reason, "closed")
})

test("a task with an open predecessor cannot be claimed", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:a", title: "A", project: "p" })
  await engine.createTask({ id: "task:b", title: "B", project: "p", blockedBy: ["task:a"] })

  const blocked = await engine.claimTask({ taskId: "task:b", sessionId: "ses_a", now: AT })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, "blocked")

  const forced = await engine.claimTask({
    taskId: "task:b",
    sessionId: "ses_a",
    ignoreDependencies: true,
    now: AT,
  })
  assert.equal(forced.ok, true)
})
}

// --- work-dependencies.test.ts ---
{
/**
 * The tests of the predecessors that do not exist.
 *
 * A predecessor that does not exist is a task that waits forever: it is never closed, so the
 * task behind it never becomes ready. The rule belongs to the engine, so the command line,
 * the MCP tool and the OpenCode tool refuse it alike - a check that lives in one caller
 * only is a check that the other callers do not have.
 */

/** The dependencies of the MCP server, with the memory store that backs them. */
function makeDeps(store: MemoryStore): RattorneyMcpDeps {
	return {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_dependencies_test",
		warn: () => {},
	}
}

/** Call a tool of the MCP server and answer with its result. */
async function callTool(
	deps: RattorneyMcpDeps,
	name: string,
	args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
	const res = await handleRattorneyMcpRequest(
		{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
		deps,
	)
	assert.ok(res, "the handler answered")
	return res
}

/** The text of the first content block of a tool result. */
function toolText(res: JsonRpcResponse): string {
	const result = res.result as { content?: Array<{ type: string; text?: string }> }
	const first = result.content?.[0]
	assert.ok(first, "the tool answered with content")
	return first.text ?? ""
}

/** Create a task in the store and answer with its id. */
async function createTask(store: MemoryStore, title: string): Promise<string> {
	const engine = new WorkEngine(store)
	const created = await engine.createTask({ title, project: "demo" })
	assert.ok(created.ok, "the task was created")
	return created.value!.id
}

test("the engine refuses a predecessor that does not exist on an update", async () => {
	const store = new MemoryStore()
	const engine = new WorkEngine(store)
	const taskId = await createTask(store, "The task that waits")

	const updated = await engine.updateTask(taskId, { blockedBy: ["task:does-not-exist"] })
	assert.equal(updated.ok, false)
	assert.equal(updated.reason, "invalid-target")
	assert.equal(updated.detail, "The predecessor task:does-not-exist does not exist.")

	// The task keeps the predecessors it had: the refused write left nothing behind.
	const stored = await store.getTask(taskId)
	assert.deepEqual(stored?.value.blockedBy, [])
})

test("the engine refuses a predecessor that does not exist on a create", async () => {
	const store = new MemoryStore()
	const engine = new WorkEngine(store)

	const created = await engine.createTask({
		title: "The task that waits",
		project: "demo",
		blockedBy: ["task:does-not-exist"],
	})
	assert.equal(created.ok, false)
	assert.equal(created.reason, "invalid-target")
	assert.equal(created.detail, "The predecessor task:does-not-exist does not exist.")

	const listed = await engine.listTasks()
	assert.equal(listed.length, 0)
})

test("the engine names every predecessor that does not exist", async () => {
	const store = new MemoryStore()
	const engine = new WorkEngine(store)
	const taskId = await createTask(store, "The task that waits")

	const updated = await engine.updateTask(taskId, { blockedBy: ["task:no-a", "task:no-b"] })
	assert.equal(updated.ok, false)
	assert.equal(updated.detail, "The predecessors task:no-a, task:no-b do not exist.")
})

test("the MCP tool refuses a predecessor that does not exist", async () => {
	const store = new MemoryStore()
	const deps = makeDeps(store)
	const taskId = await createTask(store, "The task that waits")

	const updated = await callTool(deps, "update_task", { id: taskId, blockedBy: ["task:no-a"] })
	assert.match(toolText(updated), /The predecessor task:no-a does not exist\./)

	const created = await callTool(deps, "create_task", {
		title: "The other task that waits",
		project: "demo",
		blockedBy: ["task:no-a"],
	})
	assert.match(toolText(created), /The predecessor task:no-a does not exist\./)
})

test("the command line refuses a predecessor that does not exist", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "The task that waits"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id

	const updated = await runCliCapture(
		["task", "update", taskId, "--blocked-by", "task:no-a"],
		store,
	)
	assert.equal(updated.code, 1)
	assert.match(updated.err, /The predecessor task:no-a does not exist\./)

	// The create path of the command line holds the same rule.
	const createdWithPredecessor = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "The other task", "--blocked-by", "task:no-a"],
		store,
	)
	assert.equal(createdWithPredecessor.code, 1)
	assert.match(createdWithPredecessor.err, /The predecessor task:no-a does not exist\./)
})

test("the command line applies the change when the predecessors are the ones the caller saw", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "The task that waits"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id
	const predecessor = await createTask(store, "The predecessor")

	// The task waits for nothing, and the caller says so.
	const updated = await runCliCapture(
		["task", "update", taskId, "--blocked-by", predecessor, "--expect", "none"],
		store,
	)
	assert.equal(updated.code, 0, updated.err)
	assert.deepEqual((parseMarkedJson(updated.out) as { blockedBy: string[] }).blockedBy, [predecessor])

	// The same change with the set the caller saw before it.
	const replaced = await runCliCapture(
		["task", "update", taskId, "--blocked-by", predecessor, "--expect", predecessor],
		store,
	)
	assert.equal(replaced.code, 0, replaced.err)
})

test("the command line refuses the change when the predecessors moved on", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "The task that waits"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id
	const predecessor = await createTask(store, "The predecessor")
	const other = await createTask(store, "The other predecessor")

	// Another session changed the predecessors in the meantime.
	const set = await runCliCapture(
		["task", "update", taskId, "--blocked-by", other],
		store,
	)
	assert.equal(set.code, 0, set.err)

	// The caller believed the task waited for nothing: the write is refused.
	const refused = await runCliCapture(
		["task", "update", taskId, "--blocked-by", predecessor, "--expect", "none"],
		store,
	)
	assert.equal(refused.code, 1)
	assert.match(refused.err, /The predecessors of .* are .* - the change expected none\./)

	// The graph is untouched by the refused write.
	const stored = await store.getTask(taskId)
	assert.deepEqual(stored?.value.blockedBy, [other])
})

test("the engine refuses the change when the predecessors are not the ones the caller saw", async () => {
	const store = new MemoryStore()
	const engine = new WorkEngine(store)
	const taskId = await createTask(store, "The task that waits")
	const predecessor = await createTask(store, "The predecessor")

	const refused = await engine.updateTask(
		taskId,
		{ blockedBy: [predecessor] },
		{ expectBlockedBy: ["task:another-one"] },
	)
	assert.equal(refused.ok, false)
	assert.equal(refused.reason, "conflict")
	assert.match(refused.detail ?? "", /the change expected task:another-one/)

	const stored = await store.getTask(taskId)
	assert.deepEqual(stored?.value.blockedBy, [])
})

test("the command line refuses an --expect without a change of the predecessors", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "The task that waits"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id

	const alone = await runCliCapture(["task", "update", taskId, "--expect", "none"], store)
	assert.equal(alone.code, 2)
	assert.match(alone.err, /--expect/)

	const nameless = await runCliCapture(
		["task", "update", taskId, "--blocked-by", "task:no-a", "--expect", " , "],
		store,
	)
	assert.equal(nameless.code, 2)
	assert.match(nameless.err, /--expect/)
})

test("TST-RAT-082: engine filters incidents by status and keeps linked repair tasks (SRQ-RAT-081)", async () => {
	const store = new MemoryStore()
	const engine = new WorkEngine(store)

	const task = await engine.createTask({ title: "Repair outage", project: "demo" })
	assert.equal(task.ok, true)
	const taskId = task.value!.id

	const statuses = ["open", "investigating", "mitigated", "resolved"] as const
	const byStatus = new Map<string, string>()
	for (const status of statuses) {
		const created = await engine.createIncident({
			title: `Incident in ${status} state`,
			project: "demo",
			status,
			...(status === "investigating" ? { remediationTaskIds: [taskId] } : {}),
		})
		assert.equal(created.ok, true)
		byStatus.set(status, created.value!.id)
	}
	const otherProject = await engine.createIncident({
		title: "Other project open incident",
		project: "other",
		status: "open",
	})
	assert.equal(otherProject.ok, true)

	for (const status of statuses) {
		const demoFiltered = await engine.listIncidents({ project: "demo", status })
		assert.deepEqual(
			demoFiltered.map((inc) => inc.id),
			[byStatus.get(status)],
			`expected only the ${status} demo incident`,
		)
		assert.ok(demoFiltered.every((inc) => inc.status === status))
	}

	const allOpen = await engine.listIncidents({ status: "open" })
	assert.deepEqual(
		allOpen.map((inc) => inc.id).sort(),
		[byStatus.get("open")!, otherProject.value!.id].sort(),
	)

	const linked = await engine.getIncident(byStatus.get("investigating")!)
	assert.deepEqual(linked?.remediationTaskIds, [taskId])
})
}
