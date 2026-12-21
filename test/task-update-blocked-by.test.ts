import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore } from "../src/index.js"
import { runCliCapture, parseMarkedJson } from "./work-cli-helpers.js"

/**
 * The tests of the predecessors of a task on the command line.
 *
 * The predecessors are the tasks that have to be closed before a task is worked. The CLI
 * sets them (`--blocked-by`), empties them (`--clear-blocked-by`) and refuses the mistakes:
 * both ways at once, a predecessor that does not exist, a cycle in the graph.
 */

/** Create a task on the command line and answer with its id. */
async function createTask(store: MemoryStore, title: string): Promise<string> {
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", title],
		store,
	)
	assert.equal(created.code, 0, created.err)
	return (parseMarkedJson(created.out) as { id: string }).id
}

/** The predecessors a task carries right now. */
async function predecessorsOf(store: MemoryStore, id: string): Promise<string[]> {
	const stored = await store.getTask(id)
	return stored?.value.blockedBy ?? []
}

test("the CLI sets the predecessors of a task and clears them again", async () => {
	const store = new MemoryStore()
	const first = await createTask(store, "The first predecessor")
	const second = await createTask(store, "The second predecessor")
	const taskId = await createTask(store, "The task that waits")

	const blocked = await runCliCapture(
		["task", "update", taskId, "--blocked-by", `${first}, ${second}`],
		store,
	)
	assert.equal(blocked.code, 0, blocked.err)
	assert.deepEqual((parseMarkedJson(blocked.out) as { blockedBy: string[] }).blockedBy, [
		first,
		second,
	])
	assert.deepEqual(await predecessorsOf(store, taskId), [first, second])

	// The set is replaced, not extended: the second change names the other predecessor.
	const replaced = await runCliCapture(["task", "update", taskId, "--blocked-by", second], store)
	assert.equal(replaced.code, 0, replaced.err)
	assert.deepEqual(await predecessorsOf(store, taskId), [second])

	const cleared = await runCliCapture(["task", "update", taskId, "--clear-blocked-by"], store)
	assert.equal(cleared.code, 0, cleared.err)
	assert.deepEqual((parseMarkedJson(cleared.out) as { blockedBy: string[] }).blockedBy, [])
	assert.deepEqual(await predecessorsOf(store, taskId), [])
})

test("the CLI refuses both ways to change the predecessors at once", async () => {
	const store = new MemoryStore()
	const predecessor = await createTask(store, "The predecessor")
	const taskId = await createTask(store, "The task that waits")

	const both = await runCliCapture(
		["task", "update", taskId, "--blocked-by", predecessor, "--clear-blocked-by"],
		store,
	)
	assert.equal(both.code, 2)
	assert.match(both.err, /--clear-blocked-by/)
	assert.deepEqual(await predecessorsOf(store, taskId), [])
})

test("the CLI refuses a --blocked-by that names no predecessor", async () => {
	const store = new MemoryStore()
	const taskId = await createTask(store, "The task that waits")

	const empty = await runCliCapture(["task", "update", taskId, "--blocked-by", " , "], store)
	assert.equal(empty.code, 2)
	assert.match(empty.err, /--blocked-by/)
	assert.deepEqual(await predecessorsOf(store, taskId), [])
})

test("the CLI refuses a predecessor that does not exist", async () => {
	const store = new MemoryStore()
	const taskId = await createTask(store, "The task that waits")

	const missing = await runCliCapture(
		["task", "update", taskId, "--blocked-by", "task:2026-12-05-not-there"],
		store,
	)
	assert.equal(missing.code, 1)
	assert.match(missing.err, /task:2026-12-05-not-there/)
	assert.deepEqual(await predecessorsOf(store, taskId), [])
})

test("the CLI refuses a cycle among the predecessors", async () => {
	const store = new MemoryStore()
	const first = await createTask(store, "The first task")
	const second = await createTask(store, "The second task")

	const forward = await runCliCapture(["task", "update", first, "--blocked-by", second], store)
	assert.equal(forward.code, 0, forward.err)

	// The other way round would close the cycle, so it is refused and the graph stays whole.
	const cycle = await runCliCapture(["task", "update", second, "--blocked-by", first], store)
	assert.equal(cycle.code, 1)
	assert.match(cycle.err, /cycle/)
	assert.deepEqual(await predecessorsOf(store, second), [])

	// A task that waits for itself is a cycle of one.
	const itself = await runCliCapture(["task", "update", first, "--blocked-by", first], store)
	assert.equal(itself.code, 1)
	assert.match(itself.err, /cycle/)
	assert.deepEqual(await predecessorsOf(store, first), [second])
})

test("the history of a task keeps the predecessors it had before", async () => {
	const store = new MemoryStore()
	const first = await createTask(store, "The first predecessor")
	const second = await createTask(store, "The second predecessor")
	const taskId = await createTask(store, "The task that waits")

	const blocked = await runCliCapture(["task", "update", taskId, "--blocked-by", first], store)
	assert.equal(blocked.code, 0, blocked.err)
	const changed = await runCliCapture(["task", "update", taskId, "--blocked-by", second], store)
	assert.equal(changed.code, 0, changed.err)

	const history = await runCliCapture(["task", "history", taskId], store)
	assert.equal(history.code, 0, history.err)
	const timeline = parseMarkedJson(history.out) as {
		versions: Array<{ blockedBy: string[] }>
		current: { blockedBy: string[] }
	}
	assert.equal(timeline.versions.length, 2)
	assert.deepEqual(timeline.versions[1].blockedBy, [first])
	assert.deepEqual(timeline.current.blockedBy, [second])
})

test("the help and the usage of the command name the flags of the predecessors", async () => {
	const store = new MemoryStore()

	const help = await runCliCapture(["--help"], store)
	assert.equal(help.code, 0, help.err)
	assert.match(help.out, /--blocked-by <id1,id2>/)
	assert.match(help.out, /--clear-blocked-by/)
	assert.match(help.out, /--expect <old1,old2\|none>/)

	const usage = await runCliCapture(["task", "update"], store)
	assert.equal(usage.code, 2)
	assert.match(usage.err, /--blocked-by <id1,id2>/)
	assert.match(usage.err, /--clear-blocked-by/)
	assert.match(usage.err, /--expect <old1,old2\|none>/)
})
