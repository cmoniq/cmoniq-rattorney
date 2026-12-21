import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  WorkEngine,
  readRoomPlan,
  type ShareLeftReader,
} from "../src/index.js"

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
