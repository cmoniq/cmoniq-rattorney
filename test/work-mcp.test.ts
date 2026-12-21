import test from "node:test"
import assert from "node:assert/strict"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import {
  parseMarkedJson,
} from "./work-cli-helpers.js"

test("the MCP adapter keeps the two-tier payload as well", async () => {
	const store = new MemoryStore()
	const deps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_mcp_work",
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
			title: "MCP task",
			project: "demo",
			body: "The body of the MCP task.",
			verification: ["a check"],
		}),
	) as { id: string }

	const listed = parseMarkedJson(await call("list_tasks")) as Array<Record<string, unknown>>
	assert.equal(listed.length, 1)
	assert.equal(listed[0].body, undefined)
	assert.equal(listed[0].notes, undefined)

	const ready = parseMarkedJson(await call("list_ready_tasks")) as Array<Record<string, unknown>>
	assert.equal(ready.length, 1)
	assert.equal(ready[0].body, undefined)

	const full = parseMarkedJson(await call("get_task", { id: created.id })) as {
		body: string
		notes: unknown[]
	}
	assert.equal(full.body, "The body of the MCP task.")
	assert.deepEqual(full.notes, [])
})

test("the MCP server moves a task to another project and clears the chain", async () => {
	const store = new MemoryStore()
	const deps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_mcp_work",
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
		await call("create_task", { title: "MCP task", project: "demo", chain: "demo-chain" }),
	) as { id: string }

	await call("update_task", { id: created.id, project: "other", chain: "other-chain" })
	assert.equal((await store.getTask(created.id))?.value.project, "other")
	assert.equal((await store.getTask(created.id))?.value.chain, "other-chain")

	await call("update_task", { id: created.id, chain: null })
	assert.equal((await store.getTask(created.id))?.value.chain, undefined)

	const refused = await call("update_task", { id: created.id, project: "  " })
	assert.match(refused, /project/)
	assert.equal((await store.getTask(created.id))?.value.project, "other")
})
