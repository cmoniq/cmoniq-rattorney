import test from "node:test"
import assert from "node:assert/strict"
import {
	handleRattorneyMcpRequest,
	MemoryStore,
	RequestContractEngine,
	RATTORNEY_MCP_TOOLS,
	WorkEngine,
	type JsonRpcResponse,
	type RattorneyMcpDeps,
} from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

/**
 * The tests of the update of a task - one update, three faces.
 *
 * The command line, the MCP tool and the OpenCode tool change a task in their own words,
 * but the write is one: the arguments are read in one place and the rules of the change
 * live in the engine. The tests below hold that: the two tools speak the same words, they
 * take the same arguments, and every face writes the predecessors the same way.
 */

/** The dependencies of the MCP server, with the memory store that backs them. */
function makeDeps(store: MemoryStore): RattorneyMcpDeps {
	return {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_task_update_test",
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

test("the MCP tool does not take the condition on the predecessors", async () => {
	const store = new MemoryStore()
	const deps = makeDeps(store)
	const taskId = await createTask(store, "The task that waits")
	const predecessor = await createTask(store, "The predecessor")

	// The condition belongs to the command line; the tool does not offer it.
	const mcp = RATTORNEY_MCP_TOOLS.find((tool) => tool.name === "update_task")
	assert.ok(mcp)
	const mcpProperties = mcp.inputSchema.properties as Record<string, unknown>
	assert.equal(mcpProperties.expectBlockedBy, undefined)

	// A call that names it anyway writes the predecessors - the argument is not part
	// of the vocabulary of the tool.
	const applied = await callTool(deps, "update_task", {
		id: taskId,
		blockedBy: [predecessor],
		expectBlockedBy: [],
	})
	assert.match(toolText(applied), new RegExp(predecessor))

	const stored = await store.getTask(taskId)
	assert.deepEqual(stored?.value.blockedBy, [predecessor])
})

test("CLI and MCP write the predecessors the same way", async () => {
	const store = new MemoryStore()
	const deps = makeDeps(store)
	const predecessor = await createTask(store, "The predecessor")

	// The command line.
	const cliTask = await createTask(store, "The task of the command line")
	const cli = await runCliCapture(
		["task", "update", cliTask, "--blocked-by", predecessor],
		store,
	)
	assert.equal(cli.code, 0, cli.err)

	// The MCP tool.
	const mcpTask = await createTask(store, "The task of the MCP tool")
	const mcp = await callTool(deps, "update_task", {
		id: mcpTask,
		blockedBy: [predecessor],
	})
	assert.match(toolText(mcp), new RegExp(predecessor))

	// Both writes left the same shape behind.
	for (const id of [cliTask, mcpTask]) {
		const stored = await store.getTask(id)
		assert.deepEqual(stored?.value.blockedBy, [predecessor], `the task ${id} waits for the predecessor`)
	}
})
