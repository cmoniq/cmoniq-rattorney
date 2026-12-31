import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MemoryStore } from "../src/store/memory.js"
import { SqliteStore } from "../src/store/sqlite/sqlite-store.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { ALL_TASK_STATUSES, type Task, type TaskStatus, TERMINAL_STATUSES, UNFINISHED_STATUSES } from "../src/core/work-model.js"
import { type JsonRpcResponse, RATTORNEY_MCP_TOOLS, type RattorneyMcpDeps } from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"
import { makeClient, scratchDir, startBoard } from "./offline-fixtures.js"
import { handleRattorneyMcpRequest } from "../src/adapters/mcp-server.js"
import { RequestContractEngine } from "../src/core/engine.js"
import type { AbilityCatalogData } from "../src/core/task-focus.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

// --- task-statuses.test.ts ---
{
const AT = new Date("2026-12-19T10:00:00.000Z")

test("backlog tasks can be created and updated, stay out of ready list, and refuse claims", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const created = await engine.createTask({
    id: "task:backlog-1",
    title: "Parked idea",
    project: "rattorney",
    status: "backlog",
    now: AT,
  })
  assert.equal(created.ok, true)
  assert.equal(created.value?.status, "backlog")
  assert.equal(UNFINISHED_STATUSES.includes("backlog"), true)
  assert.equal(ALL_TASK_STATUSES.includes("backlog"), true)

  const ready = await engine.listReadyTasks({ now: AT })
  assert.deepEqual(ready, [])

  const claim = await engine.claimTask({ taskId: "task:backlog-1", sessionId: "ses_1", now: AT })
  assert.equal(claim.ok, false)
  assert.equal(claim.reason, "blocked")

  // Moving backlog -> open makes it ready and claimable.
  const promoted = await engine.updateTask("task:backlog-1", { status: "open" }, { now: AT })
  assert.equal(promoted.ok, true)
  assert.equal(promoted.value?.status, "open")

  const readyAfter = await engine.listReadyTasks({ now: AT })
  assert.deepEqual(readyAfter.map((t) => t.id), ["task:backlog-1"])

  const demoted = await engine.updateTask("task:backlog-1", { status: "backlog" }, { now: AT })
  assert.equal(demoted.ok, true)
  assert.equal(demoted.value?.status, "backlog")
})

test("blocked tasks refuse claims (including zombie re-claims after block + release) until moved to open", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({
    id: "task:blocked-1",
    title: "Stalled batch work",
    project: "rattorney",
    status: "open",
    now: AT,
  })

  // Claim attempt 1, then block and release (exact Taskybara handoff sequence).
  const firstClaim = await engine.claimTask({ taskId: "task:blocked-1", sessionId: "ses_batch_1", now: AT })
  assert.equal(firstClaim.ok, true)
  assert.equal(firstClaim.value?.claim?.attempt, 1)

  const blocked = await engine.updateTask("task:blocked-1", { status: "blocked" }, { sessionId: "ses_batch_1", now: AT })
  assert.equal(blocked.ok, true)
  assert.equal(blocked.value?.status, "blocked")

  const released = await engine.releaseTask({ taskId: "task:blocked-1", sessionId: "ses_batch_1", now: AT })
  assert.equal(released.ok, true)
  assert.equal(released.value?.status, "blocked")

  // Neither the same surviving session nor another session may re-claim a blocked task.
  const zombieReclaim = await engine.claimTask({
    taskId: "task:blocked-1",
    sessionId: "ses_batch_1",
    now: new Date(AT.getTime() + 60_000),
  })
  assert.equal(zombieReclaim.ok, false)
  assert.equal(zombieReclaim.reason, "blocked")
  assert.match(zombieReclaim.detail ?? "", /move it to open first/i)

  const otherClaim = await engine.claimTask({
    taskId: "task:blocked-1",
    sessionId: "ses_other",
    now: new Date(AT.getTime() + 60_000),
  })
  assert.equal(otherClaim.ok, false)
  assert.equal(otherClaim.reason, "blocked")

  const afterRefusals = await engine.getTask("task:blocked-1")
  assert.equal(afterRefusals?.status, "blocked")
  assert.equal(afterRefusals?.claim?.attempt, 1)

  // Moving blocked -> open restores claimability and increments attempt.
  const reopened = await engine.updateTask("task:blocked-1", { status: "open" }, { now: AT })
  assert.equal(reopened.ok, true)

  const reclaimed = await engine.claimTask({
    taskId: "task:blocked-1",
    sessionId: "ses_resume",
    now: new Date(AT.getTime() + 120_000),
  })
  assert.equal(reclaimed.ok, true)
  assert.equal(reclaimed.value?.status, "ongoing")
  assert.equal(reclaimed.value?.claim?.attempt, 2)
})

test("closeTask maps completed->resolved, dropped->dropped, declined->declined, superseded->superseded", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const cases = [
    { id: "task:res", resolution: "completed" as const, expected: "resolved" as const },
    { id: "task:drp", resolution: "dropped" as const, expected: "dropped" as const },
    { id: "task:dec", resolution: "declined" as const, expected: "declined" as const },
    { id: "task:sup", resolution: "superseded" as const, expected: "superseded" as const },
  ]

  for (const c of cases) {
    await engine.createTask({
      id: c.id,
      title: c.id,
      project: "rattorney",
      verification: c.resolution === "completed" ? [] : [{ check: "skipped on non-completed" }],
      now: AT,
    })
    const closed = await engine.closeTask({
      taskId: c.id,
      resolution: c.resolution,
      sessionId: "ses_1",
      now: AT,
    })
    assert.equal(closed.ok, true, `${c.id} should close`)
    assert.equal(closed.value?.status, c.expected)
    assert.equal(closed.value?.resolution, c.resolution)

    // Claiming any terminal status is refused.
    const claim = await engine.claimTask({ taskId: c.id, sessionId: "ses_2", now: AT })
    assert.equal(claim.ok, false)
    assert.equal(claim.reason, "closed")
  }
})

test("only resolved predecessors unblock blockedBy dependents; dropped, declined, and superseded do not", async () => {
  const engine = new WorkEngine(new MemoryStore())

  for (const [predId, depId, resolution, shouldUnblock] of [
    ["task:p-res", "task:d-res", "completed", true],
    ["task:p-drp", "task:d-drp", "dropped", false],
    ["task:p-dec", "task:d-dec", "declined", false],
    ["task:p-sup", "task:d-sup", "superseded", false],
  ] as const) {
    await engine.createTask({ id: predId, title: predId, project: "rattorney", now: AT })
    await engine.createTask({
      id: depId,
      title: depId,
      project: "rattorney",
      blockedBy: [predId],
      now: AT,
    })
    const closed = await engine.closeTask({ taskId: predId, resolution, now: AT })
    assert.equal(closed.ok, true)

    const ready = await engine.listReadyTasks({ now: AT })
    assert.equal(
      ready.some((t) => t.id === depId),
      shouldUnblock,
      `${depId} ready=${shouldUnblock} after ${resolution}`,
    )
  }
})

test("createTask and updateTask refuse every terminal status", async () => {
  const engine = new WorkEngine(new MemoryStore())
  await engine.createTask({ id: "task:live", title: "Live", project: "rattorney", now: AT })

  for (const status of TERMINAL_STATUSES) {
    const created = await engine.createTask({
      id: `task:bad-${status}`,
      title: "Bad",
      project: "rattorney",
      status,
      now: AT,
    })
    assert.equal(created.ok, false)
    assert.equal(created.reason, "invalid-target")

    const updated = await engine.updateTask("task:live", { status }, { now: AT })
    assert.equal(updated.ok, false)
    assert.equal(updated.reason, "invalid-target")
  }
})

test("migrate_closed_task_status rewrites legacy closed tasks to resolved or superseded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-migrate-status-"))
  try {
    const dbPath = join(dir, "tasks.sqlite")
    const store = new SqliteStore({ path: dbPath })

    const makeLegacyTask = (id: string, status: string, resolution?: string): Task => ({
      id,
      schemaVersion: 1,
      type: "task",
      title: id,
      status: status as TaskStatus,
      project: "rattorney",
      blockedBy: [],
      verification: [],
      notes: [],
      commits: [],
      requestIds: [],
      body: "",
      createdAt: AT.toISOString(),
      updatedAt: AT.toISOString(),
      ...(resolution ? { resolution: resolution as Task["resolution"] } : {}),
    })

    await store.putTask(makeLegacyTask("task:old-completed", "closed", "completed"))
    await store.putTask(makeLegacyTask("task:old-unset", "closed"))
    await store.putTask(makeLegacyTask("task:old-superseded", "closed", "superseded"))
    await store.putTask(makeLegacyTask("task:old-wontdo", "wont-do"))
    await store.putTask(makeLegacyTask("task:keep-open", "open"))
    await store.putTask(makeLegacyTask("task:keep-declined", "declined", "declined"))

    const scriptPath = resolve(process.cwd(), "scripts", "migrate_closed_task_status.mjs")
    const mod = (await import(pathToFileURL(scriptPath).href)) as {
      migrateClosedTasks: (
        s: SqliteStore,
        opts?: { apply?: boolean },
      ) => Promise<{ total: number; migrated: Array<{ id: string; to: string }>; applied: boolean }>
    }

    // Dry-run does not mutate records.
    const dry = await mod.migrateClosedTasks(store, { apply: false })
    assert.equal(dry.applied, false)
    assert.equal(dry.total, 6)
    assert.equal(dry.migrated.length, 4)
    assert.equal((await store.getTask("task:old-completed"))?.value.status, "closed" as TaskStatus)
    assert.equal((await store.getTask("task:old-wontdo"))?.value.status, "wont-do" as TaskStatus)

    // Apply writes the migrated statuses.
    const applied = await mod.migrateClosedTasks(store, { apply: true })
    assert.equal(applied.applied, true)
    assert.equal(applied.migrated.length, 4)
    assert.equal((await store.getTask("task:old-completed"))?.value.status, "resolved")
    assert.equal((await store.getTask("task:old-unset"))?.value.status, "resolved")
    assert.equal((await store.getTask("task:old-superseded"))?.value.status, "superseded")
    assert.equal((await store.getTask("task:old-wontdo"))?.value.status, "declined")
    assert.equal((await store.getTask("task:old-wontdo"))?.value.resolution, "declined")
    assert.equal((await store.getTask("task:keep-open"))?.value.status, "open")
    assert.equal((await store.getTask("task:keep-declined"))?.value.status, "declined")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
}

// --- task-body-holds-no-checkbox.test.ts ---
{
/**
 * Proves the rule of the field `body` of the input specification (`.specify/input.md`,
 * SRQ-RAT-143): the body of a task holds no Markdown checkbox, because a check of the task is
 * given with `--verify` and recorded with its evidence.
 */

const ID = "task:2026-12-09T08-00-00-000Z-the-task"

test("create refuses a body with a checkbox and writes nothing", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)
  for (const body of ["Read it.\n- [ ] the archive is read", "- [x] done", "  - [ ] nested"]) {
    const created = await engine.createTask({ id: ID, title: "The task", project: "rattorney", body })
    assert.equal(created.ok, false, body)
    assert.equal(created.reason, "invalid-target")
    assert.match(created.detail ?? "", /holds no Markdown checkbox/)
    assert.match(created.detail ?? "", /--verify/)
  }
  assert.equal((await store.listTasks()).length, 0)
})

test("update refuses a body with a checkbox and keeps the body it had", async () => {
  const engine = new WorkEngine(new MemoryStore())
  assert.ok((await engine.createTask({ id: ID, title: "The task", project: "rattorney", body: "Read it." })).ok)

  const updated = await engine.updateTask(ID, { body: "- [ ] the archive is read" })

  assert.equal(updated.ok, false)
  assert.equal((await engine.getTask(ID))?.body, "Read it.")
})

test("a body with a list but no checkbox is taken", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const created = await engine.createTask({ id: ID, title: "The task", project: "rattorney", body: "- read [the archive]\n- [link](x)" })
  assert.equal(created.ok, true)
})

test("the command line refuses a body with a checkbox and names --verify", async () => {
  const capture = captureStreams()
  let code: number
  try {
    code = await runCli(["task", "create", "--project", "rattorney", "--title", "The task", "--body", "Read it.\n- [ ] a check"], new MemoryStore())
  } finally {
    capture.restore()
  }
  assert.notEqual(code, 0)
  assert.match(capture.stderr.join(""), /holds no Markdown checkbox/)
})
}

// --- task-create-refuses-an-existing-id.test.ts ---
{
/**
 * The defect of inc:2026-12-08-task-create-overwrites-an-existing-task-of-the-same-id-and-drops-its-history:
 * while the remote server was down, `task create` replaced a task of the same id and dropped its notes
 * and versions. Proves that create refuses an id that exists, online and offline, and that a
 * new task gets the moment of its creation to the millisecond in its id.
 */

const ID = "task:2026-12-08T22-41-07-118Z-the-first-task"

test("create refuses an id that exists and leaves the task as it was", async () => {
  const engine = new WorkEngine(new MemoryStore())
  assert.ok((await engine.createTask({ id: ID, title: "The first task", project: "rattorney" })).ok)
  await engine.addTaskNote({ taskId: ID, kind: "info", text: "the note that must survive" })

  const again = await engine.createTask({ id: ID, title: "The first task", project: "quotapus", body: "another body" })

  assert.equal(again.ok, false)
  assert.equal(again.ok ? undefined : again.reason, "conflict")
  assert.match(again.ok ? "" : (again.detail ?? ""), /Task task:2026-12-08T22-41-07-118Z-the-first-task already exists/)
  const kept = await engine.getTask(ID)
  assert.equal(kept?.project, "rattorney")
  assert.equal(kept?.notes.length, 1)
})

test("create refuses an id that exists while the remote server is down", async (t) => {
  const cacheDir = scratchDir(t)
  const server = await startBoard(new MemoryStore())
  const engine = new WorkEngine(makeClient(server.url, cacheDir, { value: Date.now() }))
  assert.ok((await engine.createTask({ id: ID, title: "The first task", project: "rattorney" })).ok)
  await engine.addTaskNote({ taskId: ID, kind: "info", text: "the note that must survive" })
  await server.close()

  const again = await engine.createTask({ id: ID, title: "The first task", project: "quotapus" })

  assert.equal(again.ok, false)
  const kept = await engine.getTask(ID)
  assert.equal(kept?.project, "rattorney")
  assert.equal(kept?.notes.length, 1)
  // A task the cache does not know is still created offline.
  assert.ok((await engine.createTask({ title: "A task of the outage", project: "rattorney" })).ok)
})

test("a new task carries the moment of its creation to the millisecond in its id", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const created = await engine.createTask({
    title: "Add a check",
    project: "rattorney",
    now: new Date("2026-12-08T22:41:07.118Z"),
  })
  assert.equal(created.value?.id, "task:2026-12-08T22-41-07-118Z-add-a-check")
})
}

// --- task-list-quiet.test.ts ---
{
/** Proves SRQ-RAT-014 quiet default task listings (`audit-plans` omitted unless `--chain` or `--all`) and CLI `task update --title --body`. */

const TEST_CATALOG: AbilityCatalogData = {
  abilities: ["skill:req-authoring-and-audit"],
  focusProfiles: { "audit-srq": ["skill:req-authoring-and-audit"] },
}

async function seedTasks(store: MemoryStore): Promise<{ humanId: string; auditId: string }> {
  const engine = new WorkEngine(store, undefined, { readCatalog: () => TEST_CATALOG })
  const human = await engine.createTask({
    project: "alpha",
    title: "Implement feature A",
    body: "Human task body",
  })
  assert.ok(human.ok && human.value)
  const audit = await engine.createTask({
    project: "alpha",
    title: "audit SRQ-ALP-001 · 1200 tokens · aabbccdd",
    chain: "audit-plans",
    body: "Original audit plan body",
    taskFocus: [{ label: "Audit", profile: "audit-srq" }],
  })
  assert.ok(audit.ok && audit.value, audit.ok ? "" : audit.detail)
  return { humanId: human.value.id, auditId: audit.value.id }
}

async function captureCli(argv: string[], store: MemoryStore): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    const code = await runCli(argv, store)
    return { code, stdout, stderr }
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
}

test("SRQ-RAT-014: CLI task list omits audit-plans by default and includes them with --chain or --all", async () => {
  const store = new MemoryStore()
  const { humanId, auditId } = await seedTasks(store)

  const def = await captureCli(["task", "list", "--project", "alpha"], store)
  assert.equal(def.code, 0)
  const defItems = JSON.parse(def.stdout) as Array<{ id: string }>
  assert.deepEqual(defItems.map((t) => t.id), [humanId])

  const all = await captureCli(["task", "list", "--project", "alpha", "--all"], store)
  assert.equal(all.code, 0)
  const allItems = JSON.parse(all.stdout) as Array<{ id: string }>
  assert.deepEqual(allItems.map((t) => t.id).sort(), [humanId, auditId].sort())

  const chained = await captureCli(["task", "list", "--project", "alpha", "--chain", "audit-plans"], store)
  assert.equal(chained.code, 0)
  const chainItems = JSON.parse(chained.stdout) as Array<{ id: string }>
  assert.deepEqual(chainItems.map((t) => t.id), [auditId])

  const ready = await captureCli(["task", "ready", "--project", "alpha"], store)
  assert.equal(ready.code, 0)
  const readyItems = JSON.parse(ready.stdout) as Array<{ id: string }>
  assert.deepEqual(readyItems.map((t) => t.id).sort(), [humanId, auditId].sort())
})

test("SRQ-RAT-014: MCP list_tasks omits audit-plans by default and includes them with chain or includeAll", async () => {
  const store = new MemoryStore()
  const { humanId, auditId } = await seedTasks(store)
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    defaultSession: "test-session",
    repoRoot: process.cwd(),
  }

  const call = async (name: string, args: Record<string, unknown>) => {
    const resp = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      deps,
    )
    const content = (resp?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "[]"
    return JSON.parse(content) as Array<{ id: string }>
  }

  assert.deepEqual((await call("list_tasks", { project: "alpha" })).map((t) => t.id), [humanId])
  assert.deepEqual((await call("list_tasks", { project: "alpha", includeAll: true })).map((t) => t.id).sort(), [humanId, auditId].sort())
  assert.deepEqual((await call("list_tasks", { project: "alpha", chain: "audit-plans" })).map((t) => t.id), [auditId])
  assert.deepEqual((await call("list_ready_tasks", { project: "alpha" })).map((t) => t.id).sort(), [humanId, auditId].sort())
})

test("CLI task update refreshes title and body in place while preserving task history", async () => {
  const store = new MemoryStore()
  const { auditId } = await seedTasks(store)

  const res = await captureCli(
    [
      "task",
      "update",
      auditId,
      "--title",
      "audit SRQ-ALP-001 · 1500 tokens · 11223344",
      "--body",
      "Updated audit plan body",
    ],
    store,
  )
  assert.equal(res.code, 0, res.stderr)
  const updated = await store.getTask(auditId)
  assert.equal(updated?.value.title, "audit SRQ-ALP-001 · 1500 tokens · 11223344")
  assert.equal(updated?.value.body, "Updated audit plan body")
  assert.equal(updated?.value.versions?.length, 1)
})
}

// --- task-update-argument.test.ts ---
{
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
}

// --- task-update-blocked-by.test.ts ---
{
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

	const help = await runCliCapture(["--help", "--all"], store)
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
}
