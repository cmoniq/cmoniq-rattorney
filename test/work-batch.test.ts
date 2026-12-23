import test from "node:test"
import assert from "node:assert/strict"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

seedBatchFocusCatalog()

const MODEL = "minimax-m3.1-flash"
const BATCH_FOCUS = [{ label: "Implement", profile: "batch-implement" }]
const BATCH_FOCUS_JSON = JSON.stringify(BATCH_FOCUS)

/** A room plan that holds the window of the next hour - the plan quotapus would write now. */
function windowAroundNow(offsetMinutes = 60): string {
	const start = new Date(Date.now() - offsetMinutes * 60_000).toISOString()
	const end = new Date(Date.now() + offsetMinutes * 60_000).toISOString()
	return JSON.stringify({ kind: "windows", windows: [{ start, end }] })
}

test("the command line marks a task as batch work and refuses a bad marking", async () => {
	const store = new MemoryStore()

	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of the command line",
			"--batch-model",
			MODEL,
			"--room-estimate",
			"0.2",
			"--task-focus",
			BATCH_FOCUS_JSON,
		],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const id = (parseMarkedJson(created.out) as { id: string }).id
	const stored = await store.getTask(id)
	assert.deepEqual(stored?.value.batch?.model, MODEL)
	assert.equal(stored?.value.batch?.roomEstimate, 0.2)

	// A room estimate above the whole week asks for more room than the subscription has.
	const refused = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task with too much room",
			"--batch-model",
			MODEL,
			"--room-estimate",
			"1.5",
		],
		store,
	)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /room estimate/)
})

test("the command line marks a task later and drops the room plan of another model", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "A task marked later"],
		store,
	)
	const id = (parseMarkedJson(created.out) as { id: string }).id

	const marked = await runCliCapture(
		["task", "update", id, "--batch-model", MODEL, "--room-estimate", "0.1"],
		store,
	)
	assert.equal(marked.code, 0, marked.err)
	assert.equal((await store.getTask(id))?.value.batch?.model, MODEL)

	await runCliCapture(["task", "plan", id, "--json", windowAroundNow()], store)
	assert.ok((await store.getTask(id))?.value.batch?.roomPlan)

	// Another model means another room: the plan of the old model describes a room that
	// the task does not live in any more.
	const remarked = await runCliCapture(
		["task", "update", id, "--batch-model", "MiniMax-M4", "--room-estimate", "0.1"],
		store,
	)
	assert.equal(remarked.code, 0, remarked.err)
	const batch = (await store.getTask(id))?.value.batch
	assert.equal(batch?.model, "MiniMax-M4")
	assert.equal(batch?.roomPlan, undefined)
})

test("the room plan is written with one command and shows up in the readable view", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A planned batch task",
			"--batch-model",
			MODEL,
			"--room-estimate",
			"0.2",
			"--task-focus",
			BATCH_FOCUS_JSON,
		],
		store,
	)
	const id = (parseMarkedJson(created.out) as { id: string }).id

	const planned = await runCliCapture(["task", "plan", id, "--json", windowAroundNow()], store)
	assert.equal(planned.code, 0, planned.err)
	const plan = (await store.getTask(id))?.value.batch?.roomPlan
	assert.equal(plan?.kind, "windows")
	assert.equal(plan?.windows?.length, 1)

	const shown = await runCliCapture(["task", "show", id, "--md"], store)
	assert.equal(shown.code, 0, shown.err)
	assert.match(shown.out, /## Room plan/)
	assert.match(shown.out, new RegExp(MODEL))
})

test("the room plan of a task that is not batch work is refused", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "A plain task"],
		store,
	)
	const id = (parseMarkedJson(created.out) as { id: string }).id

	const refused = await runCliCapture(["task", "plan", id, "--json", windowAroundNow()], store)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /not a batch task/)
	assert.equal((await store.getTask(id))?.value.batch, undefined)
})

test("the room plan of a model that the configuration does not name is parsed, not ready and shown", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of a model that left",
			"--batch-model",
			MODEL,
			"--room-estimate",
			"0.2",
			"--task-focus",
			BATCH_FOCUS_JSON,
		],
		store,
	)
	const id = (parseMarkedJson(created.out) as { id: string }).id

	const planned = await runCliCapture(
		[
			"task",
			"plan",
			id,
			"--json",
			JSON.stringify({ kind: "unconfigured-model", reason: "the model left the configuration" }),
		],
		store,
	)
	assert.equal(planned.code, 0, planned.err)
	const plan = (await store.getTask(id))?.value.batch?.roomPlan
	assert.equal(plan?.kind, "unconfigured-model")
	assert.equal(plan?.reason, "the model left the configuration")

	const shown = await runCliCapture(["task", "show", id, "--md"], store)
	assert.equal(shown.code, 0, shown.err)
	assert.match(shown.out, /unconfigured model/)

	// quotapus has no room for a task whose model the configuration does not name, so the
	// task waits for a model that runs it.
	const ready = await runCliCapture(["task", "ready"], store)
	assert.equal(ready.code, 0, ready.err)
	assert.doesNotMatch(ready.out, new RegExp(id))
})

test("the MCP tool marks a task as batch work", async () => {
	const store = new MemoryStore()
	const deps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_mcp_batch",
		warn: () => {},
	}

	const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
		const res = await handleRattorneyMcpRequest(
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
			deps,
		)
		assert.ok(res, "the handler answered")
		const result = res.result as { content?: Array<{ type: string; text?: string }> }
		return result.content?.[0]?.text ?? ""
	}

	const created = parseMarkedJson(
		await call("create_task", {
			title: "A batch task of the MCP tool",
			project: "demo",
			batch: { model: MODEL, roomEstimate: 0.2 },
			taskFocus: BATCH_FOCUS,
		}),
	) as { id: string }
	assert.equal((await store.getTask(created.id))?.value.batch?.model, MODEL)

	await call("update_task", { id: created.id, batch: { model: "MiniMax-M4", roomEstimate: 0.4 } })
	const batch = (await store.getTask(created.id))?.value.batch
	assert.equal(batch?.model, "MiniMax-M4")
	assert.equal(batch?.roomEstimate, 0.4)

	const refused = await call("update_task", {
		id: created.id,
		batch: { model: MODEL, roomEstimate: 2 },
	})
	assert.match(refused, /room estimate/)
})
