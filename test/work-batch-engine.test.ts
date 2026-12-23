import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  WorkEngine,
  readRoomPlan,
  summarizeTask,
  type ShareLeftReader,
} from "../src/index.js"
import { SqliteStore } from "../src/store/sqlite/sqlite-store.js"
import { runCliCapture, parseMarkedJson } from "./work-cli-helpers.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

seedBatchFocusCatalog()

const MODEL = "minimax-m3.1-flash"

/**
 * A reader that answers with the share left that the test names.
 *
 * The engine takes the reader instead of building it, so that the test never asks the
 * live quotapus for the room of the week.
 */
function readerOf(shareLeft: number[]): ShareLeftReader {
	let index = 0
	return async () => {
		const value = shareLeft[index] ?? shareLeft[shareLeft.length - 1] ?? 0
		index += 1
		return { state: "known", shareLeft: value, readAt: new Date().toISOString() }
	}
}

/** A reader that answers as quotapus would when it does not answer. */
const silentReader: ShareLeftReader = async () => ({
	state: "unknown",
	reason: "quotapus did not answer.",
	readAt: new Date().toISOString(),
})

function planOf(start: Date, end: Date) {
	const read = readRoomPlan({
		kind: "windows",
		windows: [{ start: start.toISOString(), end: end.toISOString() }],
	})
	assert.ok(read.ok, "the plan of the test is a plan")
	return read.plan
}

async function createBatchTask(work: WorkEngine, title: string) {
	const created = await work.createTask({
		title,
		project: "demo",
		batch: { model: MODEL, roomEstimate: 0.2 },
		taskFocus: [{ label: "Implement", profile: "batch-implement" }],
	})
	assert.ok(created.ok && created.value, "the batch task was created")
	return created.value.id
}

test("the ready list holds a batch task only while its room plan includes the current window", async () => {
	const store = new MemoryStore()
	const work = new WorkEngine(store, readerOf([0.7]))
	const id = await createBatchTask(work, "A batch task of the ready list")

	// Nobody planned the task yet, so nobody may work on it.
	let ready = await work.listReadyTasks({ project: "demo" })
	assert.equal(ready.length, 0)

	const now = new Date()
	await work.setRoomPlan(id, planOf(now, new Date(now.getTime() + 5 * 60 * 60_000)))
	ready = await work.listReadyTasks({ project: "demo" })
	assert.equal(ready.length, 1)
	assert.equal(ready[0].id, id)

	// The window is over: the task waits for the next window of the room.
	const later = new Date(now.getTime() + 6 * 60 * 60_000)
	await work.setRoomPlan(id, planOf(later, new Date(later.getTime() + 5 * 60 * 60_000)))
	ready = await work.listReadyTasks({ project: "demo", now })
	assert.equal(ready.length, 0)

	// The room of the next week is no room now either.
	const nextWeek = readRoomPlan({ kind: "next-week" })
	assert.ok(nextWeek.ok)
	await work.setRoomPlan(id, nextWeek.plan)
	ready = await work.listReadyTasks({ project: "demo", now })
	assert.equal(ready.length, 0)
})

test("the claim and the close record the share left and the measured use", async () => {
	const store = new MemoryStore()
	const work = new WorkEngine(store, readerOf([0.7, 0.64]))
	const id = await createBatchTask(work, "A measured batch task")

	const claimed = await work.claimTask({ taskId: id, sessionId: "ses_batch" })
	assert.ok(claimed.ok && claimed.value, "the batch task was claimed")
	assert.equal(claimed.value.batch?.shareLeftAtClaim?.state, "known")
	assert.equal(claimed.value.batch?.shareLeftAtClaim?.shareLeft, 0.7)

	const stepped = await work.updateFocusStep({ taskId: id, action: "conclude", evidence: "done", sessionId: "ses_batch" })
	assert.ok(stepped.ok, "the focus step was concluded")

	const closed = await work.closeTask({ taskId: id, sessionId: "ses_batch" })
	assert.ok(closed.ok && closed.value, "the batch task was closed")
	assert.equal(closed.value.batch?.shareLeftAtClose?.shareLeft, 0.64)
	// The share left falls while the task runs, so the difference is what the task used.
	assert.equal(closed.value.batch?.measuredUse?.state, "known")
	assert.ok(Math.abs((closed.value.batch?.measuredUse?.shareLeft ?? 0) - 0.06) < 1e-9)
})

test("the claim and the close land even when quotapus does not answer", async () => {
	const store = new MemoryStore()
	const work = new WorkEngine(store, silentReader)
	const id = await createBatchTask(work, "A batch task without a room")

	const claimed = await work.claimTask({ taskId: id, sessionId: "ses_batch" })
	assert.ok(claimed.ok && claimed.value, "the claim landed")
	assert.equal(claimed.value.batch?.shareLeftAtClaim?.state, "unknown")
	assert.match(claimed.value.batch?.shareLeftAtClaim?.reason ?? "", /did not answer/)

	const stepped = await work.updateFocusStep({ taskId: id, action: "conclude", evidence: "done", sessionId: "ses_batch" })
	assert.ok(stepped.ok, "the focus step was concluded")

	const closed = await work.closeTask({ taskId: id, sessionId: "ses_batch" })
	assert.ok(closed.ok && closed.value, "the close landed")
	assert.equal(closed.value.batch?.shareLeftAtClose?.state, "unknown")
	assert.equal(closed.value.batch?.measuredUse?.state, "unknown")
})

test("TST-RAT-157: the ready list keeps the unplanned batch tasks when the caller ignores the room plan", async () => {
	const store = new MemoryStore()
	const work = new WorkEngine(store, readerOf([0.7]))
	const id = await createBatchTask(work, "A batch task without quotapus")

	// Without a plan the task is not ready - unless the runner works without quotapus.
	assert.equal((await work.listReadyTasks({ project: "demo" })).length, 0)
	const ignoring = await work.listReadyTasks({ project: "demo", ignoreRoomPlan: true })
	assert.deepEqual(ignoring.map((task) => task.id), [id])

	// A plan of another window does not hide it either, and the other rules still hold:
	// a claimed task is not ready, room plan or not.
	const later = new Date(Date.now() + 24 * 3600 * 1000)
	const planned = await work.setRoomPlan(id, planOf(later, new Date(later.getTime() + 5 * 3600 * 1000)))
	assert.ok(planned.ok, "the plan was written")
	assert.equal((await work.listReadyTasks({ project: "demo", ignoreRoomPlan: true })).length, 1)
	const claimed = await work.claimTask({ taskId: id, sessionId: "ses_batch" })
	assert.ok(claimed.ok, "the task was claimed")
	assert.equal((await work.listReadyTasks({ project: "demo", ignoreRoomPlan: true })).length, 0)
})

test("TST-RAT-144: summarizeTask includes createdAt and batch.roomPlan and setRoomPlans writes a batch in one SqliteStore transaction", async () => {
	const store = new SqliteStore({ path: ":memory:" })
	try {
		const work = new WorkEngine(store, readerOf([0.7]))
		const idA = await createBatchTask(work, "Batch task A")
		const idB = await createBatchTask(work, "Batch task B")
		const plain = await work.createTask({ title: "Non-batch task", project: "demo" })
		assert.ok(plain.ok && plain.value)

		const nextWeek = readRoomPlan({ kind: "next-week" })
		assert.ok(nextWeek.ok)
		const now = new Date()
		const win = planOf(now, new Date(now.getTime() + 5 * 60 * 60_000))

		const res = await work.setRoomPlans([
			{ id: idA, plan: win },
			{ id: idB, plan: nextWeek.plan },
			{ id: plain.value.id, plan: nextWeek.plan },
			{ id: "task:missing", plan: nextWeek.plan },
		])
		assert.deepEqual(res.written.map((t) => t.id), [idA, idB])
		assert.equal(res.failed.length, 2)
		assert.deepEqual(res.failed.map((f) => f.id), [plain.value.id, "task:missing"])

		const taskA = await work.getTask(idA)
		assert.ok(taskA)
		const summaryA = summarizeTask(taskA)
		assert.equal(summaryA.createdAt, taskA.createdAt)
		assert.deepEqual(summaryA.batch?.roomPlan, win)
		assert.equal(summaryA.batch?.roomPlanKind, "windows")
		assert.equal(summaryA.batch?.readyNow, true)
	} finally {
		store.close()
	}
})

test("TST-RAT-144: CLI task plan --batch writes multiple plans and refuses malformed or duplicate entries", async () => {
	const store = new MemoryStore()
	const run = (...args: string[]) => runCliCapture(["task", ...args], store)
	const focus = JSON.stringify([{ label: "Implement", profile: "batch-implement" }])
	const createdA = await run(
		"create",
		"--project",
		"demo",
		"--title",
		"Batch CLI A",
		"--batch-model",
		MODEL,
		"--room-estimate",
		"0.1",
		"--task-focus",
		focus,
	)
	assert.equal(createdA.code, 0, createdA.err)
	const a = parseMarkedJson(createdA.out) as { id: string }
	const createdB = await run(
		"create",
		"--project",
		"demo",
		"--title",
		"Batch CLI B",
		"--batch-model",
		MODEL,
		"--room-estimate",
		"0.1",
		"--task-focus",
		focus,
	)
	assert.equal(createdB.code, 0, createdB.err)
	const b = parseMarkedJson(createdB.out) as { id: string }

	const okRes = await run(
		"plan",
		"--batch",
		"--json",
		JSON.stringify([
			{ id: a.id, plan: { kind: "next-week" } },
			{ id: b.id, plan: { kind: "unknown", reason: "offline" } },
		]),
	)
	assert.equal(okRes.code, 0, okRes.err)
	const parsed = JSON.parse(okRes.out) as { written: string[]; failed: unknown[] }
	assert.deepEqual(parsed.written, [a.id, b.id])
	assert.deepEqual(parsed.failed, [])

	const listOut = parseMarkedJson((await run("list", "--status", "open")).out) as Array<{
		id: string
		createdAt?: string
		batch?: { roomPlan?: { kind: string; reason?: string } }
	}>
	const itemB = listOut.find((t) => t.id === b.id)
	assert.ok(itemB?.createdAt)
	assert.equal(itemB?.batch?.roomPlan?.kind, "unknown")
	assert.equal(itemB?.batch?.roomPlan?.reason, "offline")

	// Duplicate IDs are refused loudly.
	const dupRes = await run(
		"plan",
		"--batch",
		"--json",
		JSON.stringify([
			{ id: a.id, plan: { kind: "next-week" } },
			{ id: a.id, plan: { kind: "next-week" } },
		]),
	)
	assert.equal(dupRes.code, 2)
})
