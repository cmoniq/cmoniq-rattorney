import test from "node:test"
import assert from "node:assert/strict"
import {
	handleRattorneyMcpRequest,
	MemoryStore,
	RequestContractEngine,
	WorkEngine,
	type JsonRpcResponse,
	type RattorneyMcpDeps,
} from "../src/index.js"
import { runCliCapture, parseMarkedJson } from "./work-cli-helpers.js"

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
