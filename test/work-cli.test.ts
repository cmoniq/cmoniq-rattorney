import test from "node:test"
import assert from "node:assert/strict"
import { handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, RATTORNEY_MCP_TOOLS, type RattorneyMcpDeps, RequestContractEngine, WorkEngine } from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

// --- work-cli.test.ts ---
{
test("CLI drives a task from creation over the ready queue and the claim to the closed task", async () => {
	const store = new MemoryStore()

	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"Demo task",
			"--body",
			"The plan of the task.",
			"--verify",
			"first check",
			"--verify",
			"second check",
		],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const summary = parseMarkedJson(created.out) as { id: string; verificationSummary: { total: number } }
	assert.equal(summary.verificationSummary.total, 2)

	// The task is ready: it has no predecessor and nobody holds it.
	const ready = await runCliCapture(["task", "ready", "--project", "demo"], store)
	assert.equal(ready.code, 0, ready.err)
	assert.match(ready.out, new RegExp(summary.id))

	const claimed = await runCliCapture(["task", "claim", summary.id, "--session", "ses_cli"], store)
	assert.equal(claimed.code, 0, claimed.err)

	const verified = await runCliCapture(
		["task", "verify", summary.id, "--index", "1", "--status", "passed", "--session", "ses_cli"],
		store,
	)
	assert.equal(verified.code, 0, verified.err)

	const noted = await runCliCapture(
		["task", "note", summary.id, "--text", "the handoff note", "--kind", "handoff"],
		store,
	)
	assert.equal(noted.code, 0, noted.err)

	// The second check is still pending - the task must not close.
	const refused = await runCliCapture(["task", "close", summary.id, "--session", "ses_cli"], store)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /second check/)

	const verifiedSecond = await runCliCapture(
		["task", "verify", summary.id, "--check", "second check", "--status", "passed", "--session", "ses_cli"],
		store,
	)
	assert.equal(verifiedSecond.code, 0, verifiedSecond.err)

	const closed = await runCliCapture(["task", "close", summary.id, "--session", "ses_cli"], store)
	assert.equal(closed.code, 0, closed.err)

	const stored = await store.getTask(summary.id)
	assert.equal(stored?.value.status, "resolved")
	assert.equal(stored?.value.verification.every((item) => item.status === "passed"), true)
	assert.equal(stored?.value.notes.length, 1)
})

test("the CLI moves a task to another project and to another chain, and clears the chain", async () => {
	const store = new MemoryStore()

	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "Move the task", "--chain", "demo-chain"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id

	const moved = await runCliCapture(
		["task", "update", taskId, "--project", "other", "--chain", "other-chain"],
		store,
	)
	assert.equal(moved.code, 0, moved.err)
	const summary = parseMarkedJson(moved.out) as { project: string; chain?: string }
	assert.equal(summary.project, "other")
	assert.equal(summary.chain, "other-chain")

	const stored = await store.getTask(taskId)
	assert.equal(stored?.value.project, "other")
	assert.equal(stored?.value.chain, "other-chain")

	const cleared = await runCliCapture(["task", "update", taskId, "--clear-chain"], store)
	assert.equal(cleared.code, 0, cleared.err)
	assert.equal((await store.getTask(taskId))?.value.chain, undefined)

	// The chain and its removal are two ways of saying one thing - not two at once.
	const both = await runCliCapture(
		["task", "update", taskId, "--chain", "another", "--clear-chain"],
		store,
	)
	assert.notEqual(both.code, 0)
	assert.match(both.err, /--clear-chain/)

	// A command that names nothing to change is a question, not a write.
	const nothing = await runCliCapture(["task", "update", taskId], store)
	assert.notEqual(nothing.code, 0)
	assert.match(nothing.err, /--project/)
})

test("the CLI refuses an empty project", async () => {
	const store = new MemoryStore()

	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "Keep the project"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id

	const refused = await runCliCapture(["task", "update", taskId, "--project", "  "], store)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /project/)
	assert.equal((await store.getTask(taskId))?.value.project, "demo")
})

test("the CLI sets the status of a task and refuses the states that close owns", async () => {
	const store = new MemoryStore()

	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "The status of the task"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const taskId = (parseMarkedJson(created.out) as { id: string }).id

	const blocked = await runCliCapture(["task", "update", taskId, "--status", "blocked"], store)
	assert.equal(blocked.code, 0, blocked.err)
	assert.equal((parseMarkedJson(blocked.out) as { status: string }).status, "blocked")
	assert.equal((await store.getTask(taskId))?.value.status, "blocked")

	// Closing a task is the work of `rattorney task close`, which checks the checklist.
	const resolved = await runCliCapture(["task", "update", taskId, "--status", "resolved"], store)
	assert.notEqual(resolved.code, 0)
	assert.match(resolved.err, /rattorney task close/)
	assert.equal((await store.getTask(taskId))?.value.status, "blocked")

	const declined = await runCliCapture(["task", "update", taskId, "--status", "declined"], store)
	assert.notEqual(declined.code, 0)
	assert.match(declined.err, /rattorney task close/)
	assert.equal((await store.getTask(taskId))?.value.status, "blocked")

	// A status that does not exist is a mistake, not a state of the task.
	const unknown = await runCliCapture(["task", "update", taskId, "--status", "waiting"], store)
	assert.notEqual(unknown.code, 0)
	assert.match(unknown.err, /Known values: backlog, open, ongoing, blocked\./)
	assert.equal((await store.getTask(taskId))?.value.status, "blocked")
})

test("CLI opens an incident, lists it and resolves it with the task that remediates it", async () => {
	const store = new MemoryStore()

	const task = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "Repair the cold build"],
		store,
	)
	assert.equal(task.code, 0, task.err)
	const taskId = (parseMarkedJson(task.out) as { id: string }).id

	const opened = await runCliCapture(
		["incident", "open", "--project", "demo", "--title", "Cold build fails", "--severity", "high"],
		store,
	)
	assert.equal(opened.code, 0, opened.err)
	const incident = parseMarkedJson(opened.out) as { id: string; status: string; severity: string }
	assert.equal(incident.severity, "high")

	const listed = await runCliCapture(["incident", "list", "--project", "demo", "--status", "open"], store)
	assert.equal(listed.code, 0, listed.err)
	assert.match(listed.out, new RegExp(incident.id))

	const updated = await runCliCapture(
		["incident", "update", incident.id, "--link-task", taskId, "--status", "resolved"],
		store,
	)
	assert.equal(updated.code, 0, updated.err)
	const summary = parseMarkedJson(updated.out) as { status: string; remediationTaskIds: string[] }
	assert.equal(summary.status, "resolved")
	assert.deepEqual(summary.remediationTaskIds, [taskId])

	const listedResolved = await runCliCapture(
		["incident", "list", "--project", "demo", "--status", "resolved"],
		store,
	)
	assert.equal(listedResolved.code, 0, listedResolved.err)
	assert.match(listedResolved.out, new RegExp(incident.id))

	const listedOpenAfter = await runCliCapture(
		["incident", "list", "--project", "demo", "--status", "open"],
		store,
	)
	assert.equal(listedOpenAfter.code, 0, listedOpenAfter.err)
	assert.doesNotMatch(listedOpenAfter.out, new RegExp(incident.id))

	const shown = await runCliCapture(["incident", "show", incident.id], store)
	assert.equal(shown.code, 0, shown.err)
	assert.match(shown.out, /"resolved"/)
})

async function callWorkMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown> = {}): Promise<string> {
	const res = (await handleRattorneyMcpRequest(
		{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
		deps,
	)) as JsonRpcResponse
	if (res.error) return res.error.message
	const result = res.result as { content?: Array<{ type: string; text?: string }> }
	return result.content?.[0]?.text ?? ""
}

test("the two-tier tools keep the body and the notes out of the listings", async () => {
	const store = new MemoryStore()
	const deps: RattorneyMcpDeps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_tools",
		warn: () => {},
	}

	const toolNames = new Set(RATTORNEY_MCP_TOOLS.map((t) => t.name))
	for (const name of [
		"list_tasks",
		"list_ready_tasks",
		"get_task",
		"get_task_history",
		"list_incidents",
		"get_incident",
		"create_task",
		"claim_task",
		"release_task",
		"update_task",
		"close_task",
		"report_incident",
		"update_incident",
	]) {
		assert.ok(toolNames.has(name), `tool ${name} should be registered`)
	}

	const created = await callWorkMcp(deps, "create_task", {
		title: "Two tier task",
		project: "demo",
		body: "The body of the task.",
		verification: ["a check"],
	})
	const taskId = (parseMarkedJson(created) as { id: string }).id

	await callWorkMcp(deps, "update_task", {
		id: taskId,
		note: { text: "a note of the task", kind: "info" },
	})

	const listed = parseMarkedJson(await callWorkMcp(deps, "list_tasks")) as Array<Record<string, unknown>>
	assert.equal(listed.length, 1)
	const entry = listed[0]
	assert.deepEqual(Object.keys(entry).sort(), [
		"blockedBy",
		"createdAt",
		"effectiveStatus",
		"holdReasons",
		"id",
		"isReady",
		"project",
		"shortId",
		"status",
		"title",
		"verificationSummary",
	])
	assert.equal(entry.body, undefined)
	assert.equal(entry.notes, undefined)
	assert.equal(entry.claim, undefined)
	assert.deepEqual(entry.verificationSummary, {
		total: 1,
		passed: 0,
		failed: 0,
		skipped: 0,
		pending: 1,
	})

	const ready = parseMarkedJson(await callWorkMcp(deps, "list_ready_tasks")) as Array<Record<string, unknown>>
	assert.equal(ready.length, 1)
	assert.equal(ready[0].body, undefined)
	assert.equal(ready[0].notes, undefined)

	const full = parseMarkedJson(await callWorkMcp(deps, "get_task", { id: taskId })) as {
		body: string
		notes: Array<{ text: string }>
		verification: Array<{ check: string }>
	}
	assert.equal(full.body, "The body of the task.")
	assert.equal(full.notes.length, 1)
	assert.equal(full.notes[0].text, "a note of the task")
	assert.equal(full.verification[0].check, "a check")
})

test("the update_task tool moves a task to another project and clears the chain", async () => {
	const store = new MemoryStore()
	const deps: RattorneyMcpDeps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_tools",
		warn: () => {},
	}

	const created = await callWorkMcp(deps, "create_task", {
		title: "A moved task",
		project: "demo",
		chain: "demo-chain",
	})
	const taskId = (parseMarkedJson(created) as { id: string }).id

	const moved = await callWorkMcp(deps, "update_task", {
		id: taskId,
		project: "other",
		chain: "other-chain",
	})
	assert.match(moved, /"project": "other"/)
	assert.equal((await store.getTask(taskId))?.value.chain, "other-chain")

	// The chain is cleared by null - the one way to clear it.
	const cleared = await callWorkMcp(deps, "update_task", { id: taskId, chain: null })
	assert.match(cleared, /"id"/)
	assert.equal((await store.getTask(taskId))?.value.chain, undefined)

	// An empty project is refused, and the task keeps the project it has.
	const refused = await callWorkMcp(deps, "update_task", { id: taskId, project: "  " })
	assert.match(refused, /project/)
	assert.equal((await store.getTask(taskId))?.value.project, "other")
})
}

// --- work-mcp.test.ts ---
{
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

test("get_incident returns full evidence and root cause while list_incidents stays compact", async () => {
	const store = new MemoryStore()
	const deps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_mcp_inc",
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

	const opened = parseMarkedJson(
		await call("report_incident", {
			title: "Sandbox ENOENT on CLI fallback",
			project: "rattorney",
			severity: "high",
			evidence: "ENOENT: mkdir '/home/user/.local/state/rattorney'",
		}),
	) as { id: string }

	await call("update_incident", {
		id: opened.id,
		status: "investigating",
		rootCause: "get_incident MCP tool was missing",
	})

	const listed = parseMarkedJson(await call("list_incidents", { project: "rattorney" })) as Array<
		Record<string, unknown>
	>
	assert.equal(listed.length, 1)
	assert.equal(listed[0].evidence, undefined)
	assert.equal(listed[0].rootCause, undefined)

	const full = parseMarkedJson(await call("get_incident", { id: opened.id })) as {
		id: string
		status: string
		severity: string
		evidence: string
		rootCause: string
	}
	assert.equal(full.id, opened.id)
	assert.equal(full.status, "investigating")
	assert.equal(full.severity, "high")
	assert.equal(full.evidence, "ENOENT: mkdir '/home/user/.local/state/rattorney'")
	assert.equal(full.rootCause, "get_incident MCP tool was missing")

	const missing = await call("get_incident", { id: `${opened.id}x` })
	assert.match(missing, /does not exist/)
	assert.ok(missing.includes(opened.id), "suggests nearest incident id")

	const empty = await call("get_incident", { id: "  " })
	assert.match(empty, /incident id is required/i)
})

test("the MCP server refuses a lease length that is not a positive number of minutes", async () => {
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
		await call("create_task", { title: "MCP lease", project: "demo" }),
	) as { id: string }

	const refused = await call("claim_task", { id: created.id, leaseMinutes: 0 })
	assert.match(refused, /positive number of minutes/)
	assert.equal((await store.getTask(created.id))?.value.claim, undefined)

	const claimed = parseMarkedJson(
		await call("claim_task", { id: created.id, leaseMinutes: 45 }),
	) as { claim: { leaseExpiresAt: string } }
	assert.ok(claimed.claim.leaseExpiresAt, "the claim of a positive length carries a lease")
})

test("TST-RAT-082: CLI and MCP incident list filter strictly by each incident status (SRQ-RAT-081)", async () => {
	const store = new MemoryStore()
	const deps: RattorneyMcpDeps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_inc_status",
		warn: () => {},
	}

	const statuses = ["open", "investigating", "mitigated", "resolved"] as const
	const idsByStatus = new Map<string, string>()

	for (const status of statuses) {
		const opened = await runCliCapture(
			["incident", "open", "--project", "demo", "--title", `Status check ${status}`, "--severity", "medium"],
			store,
		)
		assert.equal(opened.code, 0, opened.err)
		const id = (parseMarkedJson(opened.out) as { id: string }).id
		if (status !== "open") {
			const updated = await runCliCapture(["incident", "update", id, "--status", status], store)
			assert.equal(updated.code, 0, updated.err)
		}
		idsByStatus.set(status, id)
	}

	for (const status of statuses) {
		const cliListed = await runCliCapture(["incident", "list", "--status", status], store)
		assert.equal(cliListed.code, 0, cliListed.err)
		const cliRows = parseMarkedJson(cliListed.out) as Array<{ id: string; status: string }>
		assert.deepEqual(
			cliRows.map((row) => row.id),
			[idsByStatus.get(status)],
			`CLI --status ${status} must return only the ${status} incident`,
		)
		assert.equal(cliRows[0]?.status, status)

		const res = (await handleRattorneyMcpRequest(
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_incidents", arguments: { status } } },
			deps,
		)) as JsonRpcResponse
		assert.equal(res.error, undefined)
		const mcpRaw = ((res.result as { content?: Array<{ type: string; text?: string }> }).content?.[0]?.text) ?? ""
		const mcpRows = parseMarkedJson(mcpRaw) as Array<{ id: string; status: string }>
		assert.deepEqual(
			mcpRows.map((row) => row.id),
			[idsByStatus.get(status)],
			`MCP list_incidents({ status: "${status}" }) must return only the ${status} incident`,
		)
		assert.equal(mcpRows[0]?.status, status)
	}
})
}
