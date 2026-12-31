import test from "node:test"
import assert from "node:assert/strict"
import { handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, type RattorneyMcpDeps, readTaskHistory, RequestContractEngine, runCli, type Store, WorkEngine } from "../src/index.js"
import { captureStreams } from "./cli-capture.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { makeClient, portOf, REPO, scratchDir, startBoard } from "./offline-fixtures.js"

// --- task-history.test.ts ---
{
/** Run the CLI and capture what it wrote to stdout - the Markdown path writes there directly. */
async function runCliStdout(
  argv: string[],
  store: Store,
): Promise<{ code: number; out: string; err: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, out: capture.stdout.join(""), err: capture.stderr.join("") }
  } finally {
    capture.restore()
  }
}

/** The text of the first content block of a tool result. */
function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return first.text ?? ""
}

test("a change keeps the earlier version with the time and the session of the change", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:2026-12-05-history",
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })

  const changed = await work.updateTask(
    "task:2026-12-05-history",
    { title: "The second title" },
    { sessionId: "ses_change" },
  )
  assert.ok(changed.ok && changed.value)

  const history = await readTaskHistory(store, "task:2026-12-05-history")
  assert.ok(history, "the task has a history")
  assert.equal(history.versions.length, 1, "the change kept the earlier version")
  const version = history.versions[0]
  assert.ok(version)
  assert.equal(version.title, "The first title", "the version holds the earlier title")
  assert.equal(version.body, "The first body", "the version holds the earlier body")
  assert.equal(version.verification.length, 1)
  assert.equal(version.session, "ses_change", "the version names the session of the change")
  assert.equal(new Date(version.at).toISOString(), version.at, "the version names the time of the change")
  assert.equal(history.current.title, "The second title", "the current state is the new one")
  assert.equal(history.current.at, version.at, "the current state began with the last change")
})

test("changing predecessors (blockedBy) preserves the earlier version (SRQ-RAT-135)", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:2026-12-05-pred-a",
    title: "Predecessor A",
    project: "demo",
  })
  await work.createTask({
    id: "task:2026-12-05-pred-target",
    title: "Target task",
    project: "demo",
  })

  const updated = await work.updateTask(
    "task:2026-12-05-pred-target",
    { blockedBy: ["task:2026-12-05-pred-a"] },
    { sessionId: "ses_pred" },
  )
  assert.ok(updated.ok && updated.value, updated.detail)

  const history = await readTaskHistory(store, "task:2026-12-05-pred-target")
  assert.ok(history)
  assert.equal(history.versions.length, 1, "changing predecessors kept the earlier version")
  assert.deepEqual(history.versions[0]?.blockedBy ?? [], [])
  assert.equal(history.versions[0]?.session, "ses_pred")
  assert.deepEqual(history.current.blockedBy, ["task:2026-12-05-pred-a"])
})

test("several changes keep every earlier version in the order of the changes", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:2026-12-05-order",
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })

  await work.updateTask("task:2026-12-05-order", { title: "The second title" }, { sessionId: "ses_a" })
  await work.updateTask("task:2026-12-05-order", { body: "The second body" }, { sessionId: "ses_b" })
  const checked = await work.updateVerification({
    taskId: "task:2026-12-05-order",
    index: 1,
    status: "passed",
    comment: "the proof",
    sessionId: "ses_c",
  })
  assert.ok(checked.ok && checked.value, checked.detail)
  await work.updateTask("task:2026-12-05-order", { chain: "demo-chain" }, { sessionId: "ses_d" })

  const history = await readTaskHistory(store, "task:2026-12-05-order")
  assert.ok(history)
  assert.equal(history.versions.length, 4, "every change kept its earlier version")
  assert.deepEqual(
    history.versions.map((version) => version.title),
    ["The first title", "The second title", "The second title", "The second title"],
    "the versions read from the oldest to the newest",
  )
  assert.deepEqual(
    history.versions.map((version) => version.body),
    ["The first body", "The first body", "The second body", "The second body"],
  )
  assert.deepEqual(
    history.versions.map((version) => version.verification[0]?.status),
    ["pending", "pending", "pending", "passed"],
    "the check joined the history when it was recorded",
  )
  assert.equal(history.versions[3]?.chain, undefined, "the chain was empty before the last change")
  assert.equal(history.current.chain, "demo-chain")
  assert.equal(history.current.verification[0]?.status, "passed")
  assert.equal(history.current.verification[0]?.comment, "the proof")
})

test("a note leaves the history as it was - it changes no tracked field", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({ id: "task:2026-12-05-note", title: "A task", project: "demo" })
  await work.updateTask("task:2026-12-05-note", { title: "Another title" }, { sessionId: "ses_a" })

  const before = await readTaskHistory(store, "task:2026-12-05-note")
  assert.ok(before)
  await work.addTaskNote({ taskId: "task:2026-12-05-note", text: "a note", kind: "info" })
  const after = await readTaskHistory(store, "task:2026-12-05-note")
  assert.ok(after)
  assert.deepEqual(
    after.versions.map((version) => version.at),
    before.versions.map((version) => version.at),
    "the note added no version",
  )
})

test("the claim and the release move the status, so both are versions", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({ id: "task:2026-12-05-claim", title: "A task", project: "demo" })

  const claimed = await work.claimTask({ taskId: "task:2026-12-05-claim", sessionId: "ses_claim" })
  assert.ok(claimed.ok)
  const released = await work.releaseTask({ taskId: "task:2026-12-05-claim", sessionId: "ses_claim" })
  assert.ok(released.ok)

  const history = await readTaskHistory(store, "task:2026-12-05-claim")
  assert.ok(history)
  assert.equal(history.versions.length, 2, "the claim and the release kept their earlier versions")
  assert.equal(history.versions[0]?.status, "open", "the task was open before the claim")
  assert.equal(history.versions[1]?.status, "ongoing", "the task was claimed before the release")
  assert.equal(history.current.status, "open")
})

test("several changes while the remote server is down reach the remote server with every earlier version", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })
  const work = new WorkEngine(store)

  // The task exists while the remote server is up.
  await work.createTask({
    id: "task:offline:history",
    title: "The first title",
    project: "demo",
    body: "The first body",
  })
  await server.close()

  // Three changes while the remote server is down.
  await work.updateTask("task:offline:history", { title: "The second title" }, { sessionId: "ses_offline_a" })
  await work.updateTask("task:offline:history", { title: "The third title" }, { sessionId: "ses_offline_b" })
  await work.updateTask("task:offline:history", { body: "The body of the third title" }, { sessionId: "ses_offline_c" })

  // The checkout reads what it wrote: the versions are there before the sync.
  const offline = await readTaskHistory(store, "task:offline:history")
  assert.ok(offline)
  assert.equal(offline.versions.length, 3, "the offline changes kept their earlier versions")

  // The remote server comes back and the sync hands the queued write over.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync()
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.rejected, 0)

  // The remote server holds every earlier version of the task.
  const doc = await board.getTask("task:offline:history")
  assert.ok(doc, "the task reached the remote server")
  assert.equal(doc.value.versions?.length, 3, "the remote server holds the versions of the offline changes")
  assert.deepEqual(
    doc.value.versions?.map((version) => version.title),
    ["The first title", "The second title", "The third title"],
  )
  assert.deepEqual(
    doc.value.versions?.map((version) => version.session),
    ["ses_offline_a", "ses_offline_b", "ses_offline_c"],
    "the remote server holds the session of every offline change",
  )
})

test("the command line shows the history in the order of the changes", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({
    id: "task:cli:history",
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })
  await work.updateTask("task:cli:history", { title: "The second title" }, { sessionId: "ses_cli" })

  const asJson = await runCliStdout(["task", "history", "task:cli:history"], store)
  assert.equal(asJson.code, 0, asJson.err)
  const history = parseMarkedJson(asJson.out) as {
    versions: Array<{ title: string; session?: string }>
    current: { title: string }
  }
  assert.equal(history.versions.length, 1)
  assert.equal(history.versions[0]?.title, "The first title")
  assert.equal(history.versions[0]?.session, "ses_cli")
  assert.equal(history.current.title, "The second title")

  const asMarkdown = await runCliStdout(["task", "history", "task:cli:history", "--md"], store)
  assert.equal(asMarkdown.code, 0, asMarkdown.err)
  assert.match(asMarkdown.out, /# History of The second title/)
  assert.match(asMarkdown.out, /## Version 1 — until .+changed by session ses_cli/)
  assert.match(asMarkdown.out, /## Current — since /)
})

test("the MCP tool shows the history of a task", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_history",
    warn: () => {},
  }
  await work.createTask({ id: "task:mcp:history", title: "The first title", project: "demo" })
  await work.updateTask("task:mcp:history", { title: "The second title" }, { sessionId: "ses_mcp" })

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_task_history", arguments: { id: "task:mcp:history" } },
    },
    deps,
  )
  assert.ok(res, "the handler answered")
  const history = parseMarkedJson(toolText(res)) as {
    versions: Array<{ title: string; session?: string }>
    current: { title: string }
  }
  assert.equal(history.versions.length, 1)
  assert.equal(history.versions[0]?.title, "The first title")
  assert.equal(history.versions[0]?.session, "ses_mcp")
  assert.equal(history.current.title, "The second title")
})
}

// --- task-diff.test.ts ---
{
/** The diff as the reader receives it. */
interface Diff {
  id: string
  since: string
  currentSince: string
  changedFields: string[]
  current: { title?: string; status?: string; body?: string; chain?: string }
  changes: Array<{ at: string; session?: string; fields: string[] }>
}

/**
 * Run the CLI and capture what it wrote.
 *
 * The JSON and the Markdown go to stdout, the refusals to stderr; both streams are captured.
 */
async function runCliCaptureBoth(
  argv: string[],
  store: Store,
): Promise<{ code: number; out: string; err: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, out: capture.stdout.join(""), err: capture.stderr.join("") }
  } finally {
    capture.restore()
  }
}

/** The text of the first content block of a tool result. */
function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return first.text ?? ""
}

/**
 * Wait for the clock to move past the current millisecond.
 *
 * The times of a task are ISO strings with a millisecond resolution. A change in the
 * same millisecond as the creation would be as old as the creation, and a diff that
 * measures against the creation would not name it.
 */
async function waitForNextMillisecond(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5))
}

/**
 * A task with two changes after its creation, and the time it was created at.
 *
 * The reference time of the diff is the creation: both changes are after it.
 */
async function makeTaskWithChanges(store: Store): Promise<{ id: string; since: string }> {
  const work = new WorkEngine(store)
  const id = "task:2026-12-07-diff"
  await work.createTask({
    id,
    title: "The first title",
    project: "demo",
    body: "The first body",
    verification: [{ check: "the first check" }],
  })
  const history = await readTaskHistory(store, id)
  assert.ok(history, "the task has a history")
  await waitForNextMillisecond()
  await work.updateTask(id, { title: "The second title" }, { sessionId: "ses_diff" })
  await work.updateTask(id, { body: "The second body" }, { sessionId: "ses_diff" })
  return { id, since: history.current.at }
}

test("the diff shows only what changed after the time", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)

  const res = await runCliCaptureBoth(["task", "show", id, "--diff", "--since", since], store)
  assert.equal(res.code, 0, res.err)
  const diff = parseMarkedJson(res.out) as Diff
  assert.deepEqual(diff.changedFields, ["title", "body"], "the diff names the fields that changed")
  assert.equal(diff.current.title, "The second title", "the diff carries the value now")
  assert.equal(diff.current.body, "The second body")
  assert.equal(diff.changes.length, 2, "the diff names both changes")
  assert.deepEqual(diff.changes[0]?.fields, ["title"])
  assert.equal(diff.changes[0]?.session, "ses_diff", "the change names the session that made it")
  assert.deepEqual(diff.changes[1]?.fields, ["body"])
  assert.ok(diff.currentSince, "the diff names the time of the state now")
})

test("the diff of a task that changed nothing after the time is empty", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)
  const history = await readTaskHistory(store, id)
  assert.ok(history)

  const res = await runCliCaptureBoth(
    ["task", "show", id, "--diff", "--since", history.current.at],
    store,
  )
  assert.equal(res.code, 0, res.err)
  const diff = parseMarkedJson(res.out) as Diff
  assert.deepEqual(diff.changedFields, [], "no field changed after the last change")
  assert.equal(diff.changes.length, 0, "no change is after the last change")
})

test("a read without the option is the full record", async () => {
  const store = new MemoryStore()
  const { id } = await makeTaskWithChanges(store)

  const res = await runCliCaptureBoth(["task", "show", id], store)
  assert.equal(res.code, 0, res.err)
  const record = parseMarkedJson(res.out) as {
    title: string
    body: string
    verification: Array<{ check: string }>
    currentSince: string
  }
  assert.equal(record.title, "The second title", "the record holds the whole task")
  assert.equal(record.body, "The second body")
  assert.equal(record.verification.length, 1, "the record holds the checklist")
  assert.ok(record.currentSince, "the record names the time of the state now")

  const asMarkdown = await runCliCaptureBoth(["task", "show", id, "--md"], store)
  assert.equal(asMarkdown.code, 0, asMarkdown.err)
  assert.match(asMarkdown.out, /- current since: /)
  assert.match(asMarkdown.out, /The second body/)
})

test("the diff of the command line reads in Markdown", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)

  const res = await runCliCaptureBoth(["task", "show", id, "--diff", "--since", since, "--md"], store)
  assert.equal(res.code, 0, res.err)
  assert.match(res.out, /# Changes of The second title/)
  assert.match(res.out, /- changed: title, body/)
  assert.match(res.out, /## The changes after that time/)
  assert.match(res.out, /ses_diff/)
})

test("the command line refuses a half given option", async () => {
  const store = new MemoryStore()
  const { id, since } = await makeTaskWithChanges(store)

  const withoutTime = await runCliCaptureBoth(["task", "show", id, "--diff"], store)
  assert.equal(withoutTime.code, 2)
  assert.match(withoutTime.err, /--diff needs --since/)

  const withoutDiff = await runCliCaptureBoth(["task", "show", id, "--since", since], store)
  assert.equal(withoutDiff.code, 2)
  assert.match(withoutDiff.err, /--since <time> needs --diff/)

  const unreadable = await runCliCaptureBoth(["task", "show", id, "--diff", "--since", "yesterday"], store)
  assert.equal(unreadable.code, 2)
  assert.match(unreadable.err, /is not one/)
})

test("the MCP tool shows the diff of a task", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_diff",
    warn: () => {},
  }
  const { id, since } = await makeTaskWithChanges(store)

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_task", arguments: { id, diff: true, since } },
    },
    deps,
  )
  assert.ok(res, "the handler answered")
  const diff = parseMarkedJson(toolText(res)) as Diff
  assert.deepEqual(diff.changedFields, ["title", "body"], "the tool names the fields that changed")
  assert.equal(diff.changes.length, 2)

  const full = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_task", arguments: { id } },
    },
    deps,
  )
  assert.ok(full, "the handler answered")
  const record = parseMarkedJson(toolText(full)) as { title: string; currentSince: string }
  assert.equal(record.title, "The second title", "a read without the option is the full record")
  assert.ok(record.currentSince, "the record names the time of the state now")
})
}

// --- task-note-repeat.test.ts ---
{
/**
 * Proves TST-RAT-189: a note that repeats the last note counts on that note instead of
 * joining it, and the count is named wherever the task is shown (SRQ-RAT-189).
 */

/** The moment of the first note of the tests - the notes are written at a known time. */
const FIRST_AT = new Date("2026-12-20T10:00:00.000Z")
/** A minute - the distance between two notes of the tests. */
const MINUTE = 60 * 1000

/** The moment of the n-th note of the tests, counting the first as the first. */
function at(noteNumber: number): Date {
	return new Date(FIRST_AT.getTime() + (noteNumber - 1) * MINUTE)
}

/** The moment of the n-th note of the tests as the record writes it. */
function atIso(noteNumber: number): string {
	return at(noteNumber).toISOString()
}

test("TST-RAT-189: a third identical handoff note counts on the last note", async () => {
	const engine = new WorkEngine(new MemoryStore())
	await engine.createTask({ id: "task:repeat", title: "Repeated notes", project: "demo" })

	await engine.addTaskNote({ taskId: "task:repeat", text: "the handoff", kind: "handoff", now: at(1) })
	await engine.addTaskNote({ taskId: "task:repeat", text: "the handoff", kind: "handoff", now: at(2) })
	const third = await engine.addTaskNote({
		taskId: "task:repeat",
		text: "the handoff",
		kind: "handoff",
		now: at(3),
	})

	assert.equal(third.value?.notes.length, 1)
	assert.equal(third.value?.notes[0].text, "the handoff")
	assert.equal(third.value?.notes[0].kind, "handoff")
	assert.equal(third.value?.notes[0].count, 3)
	assert.equal(third.value?.notes[0].lastRepeatAt, atIso(3))
	// The note keeps the moment of its first writing.
	assert.equal(third.value?.notes[0].at, atIso(1))
})

test("TST-RAT-189: a note of another text or another kind is a new note", async () => {
	const engine = new WorkEngine(new MemoryStore())
	await engine.createTask({ id: "task:other", title: "Other notes", project: "demo" })

	await engine.addTaskNote({ taskId: "task:other", text: "the handoff", kind: "handoff", now: at(1) })
	await engine.addTaskNote({ taskId: "task:other", text: "the handoff", kind: "handoff", now: at(2) })
	// The same text with another kind is another note.
	const otherKind = await engine.addTaskNote({
		taskId: "task:other",
		text: "the handoff",
		kind: "info",
		now: at(3),
	})
	assert.equal(otherKind.value?.notes.length, 2)
	assert.equal(otherKind.value?.notes[1].kind, "info")
	assert.equal(otherKind.value?.notes[1].count, undefined)
	assert.equal(otherKind.value?.notes[1].lastRepeatAt, undefined)

	// Another text with the same kind is another note.
	const otherText = await engine.addTaskNote({
		taskId: "task:other",
		text: "another text",
		kind: "handoff",
		now: at(4),
	})
	assert.equal(otherText.value?.notes.length, 3)
	assert.equal(otherText.value?.notes[2].text, "another text")
	assert.equal(otherText.value?.notes[2].count, undefined)
})

test("TST-RAT-189: only the last note is compared - an earlier note that comes back is a new note", async () => {
	const engine = new WorkEngine(new MemoryStore())
	await engine.createTask({ id: "task:earlier", title: "Earlier notes", project: "demo" })

	await engine.addTaskNote({ taskId: "task:earlier", text: "the first", kind: "handoff", now: at(1) })
	await engine.addTaskNote({ taskId: "task:earlier", text: "the second", kind: "handoff", now: at(2) })
	const again = await engine.addTaskNote({
		taskId: "task:earlier",
		text: "the first",
		kind: "handoff",
		now: at(3),
	})

	assert.equal(again.value?.notes.length, 3)
	assert.equal(again.value?.notes[2].text, "the first")
	assert.equal(again.value?.notes[2].count, undefined)
})

test("TST-RAT-189: a note without a kind counts on the last note without a kind", async () => {
	const engine = new WorkEngine(new MemoryStore())
	await engine.createTask({ id: "task:kindless", title: "Kindless notes", project: "demo" })

	await engine.addTaskNote({ taskId: "task:kindless", text: "the plain note", now: at(1) })
	const second = await engine.addTaskNote({ taskId: "task:kindless", text: "the plain note", now: at(2) })
	assert.equal(second.value?.notes.length, 1)
	assert.equal(second.value?.notes[0].kind, undefined)
	assert.equal(second.value?.notes[0].count, 2)
	assert.equal(second.value?.notes[0].lastRepeatAt, atIso(2))

	// A note of the same text with a kind is another note.
	const third = await engine.addTaskNote({
		taskId: "task:kindless",
		text: "the plain note",
		kind: "info",
		now: at(3),
	})
	assert.equal(third.value?.notes.length, 2)
	assert.equal(third.value?.notes[1].kind, "info")
	assert.equal(third.value?.notes[1].count, undefined)
})

test("TST-RAT-189: a fourth repeat counts on the note again", async () => {
	const engine = new WorkEngine(new MemoryStore())
	await engine.createTask({ id: "task:fourth", title: "Fourth note", project: "demo" })

	await engine.addTaskNote({ taskId: "task:fourth", text: "the handoff", kind: "handoff", now: at(1) })
	await engine.addTaskNote({ taskId: "task:fourth", text: "the handoff", kind: "handoff", now: at(2) })
	await engine.addTaskNote({ taskId: "task:fourth", text: "the handoff", kind: "handoff", now: at(3) })
	const fourth = await engine.addTaskNote({
		taskId: "task:fourth",
		text: "the handoff",
		kind: "handoff",
		now: at(4),
	})

	assert.equal(fourth.value?.notes.length, 1)
	assert.equal(fourth.value?.notes[0].count, 4)
	assert.equal(fourth.value?.notes[0].lastRepeatAt, atIso(4))
	assert.equal(fourth.value?.notes[0].at, atIso(1))
})

test("TST-RAT-189: a note whose text differs by a space is another note", async () => {
	const engine = new WorkEngine(new MemoryStore())
	await engine.createTask({ id: "task:space", title: "Spaced notes", project: "demo" })

	await engine.addTaskNote({ taskId: "task:space", text: "the handoff", kind: "handoff", now: at(1) })
	const spaced = await engine.addTaskNote({
		taskId: "task:space",
		text: "the handoff ",
		kind: "handoff",
		now: at(2),
	})

	assert.equal(spaced.value?.notes.length, 2)
	assert.equal(spaced.value?.notes[1].count, undefined)
})

test("TST-RAT-189: the CLI and the MCP name the count of a repeated note", async () => {
	const store = new MemoryStore()
	const created = await runCliCapture(
		["task", "create", "--project", "demo", "--title", "Repeated notes"],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const id = (parseMarkedJson(created.out) as { id: string }).id

	for (let noteNumber = 1; noteNumber <= 3; noteNumber += 1) {
		const noted = await runCliCapture(
			["task", "note", id, "--text", "the handoff", "--kind", "handoff"],
			store,
		)
		assert.equal(noted.code, 0, noted.err)
	}

	const shown = await runCliCapture(["task", "show", id], store)
	assert.equal(shown.code, 0, shown.err)
	const record = parseMarkedJson(shown.out) as {
		notes: Array<{ count?: number; lastRepeatAt?: string }>
	}
	assert.equal(record.notes.length, 1)
	assert.equal(record.notes[0].count, 3)
	assert.equal(typeof record.notes[0].lastRepeatAt, "string")

	const markdown = await runCliCapture(["task", "show", id, "--md"], store)
	assert.equal(markdown.code, 0, markdown.err)
	assert.match(markdown.out, /3 times/)
	assert.match(markdown.out, /last repeat/)

	const deps = {
		engine: new RequestContractEngine(store),
		store,
		work: new WorkEngine(store),
		defaultSession: "ses_mcp_notes",
		warn: () => {},
	}
	const answered = await handleRattorneyMcpRequest(
		{
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_task", arguments: { id } },
		},
		deps,
	)
	assert.ok(answered, "the MCP server answered")
	const result = answered.result as { content?: Array<{ type: string; text?: string }> }
	const task = parseMarkedJson(result.content?.[0]?.text ?? "") as {
		notes: Array<{ count?: number; lastRepeatAt?: string }>
	}
	assert.equal(task.notes.length, 1)
	assert.equal(task.notes[0].count, 3)
	assert.equal(typeof task.notes[0].lastRepeatAt, "string")
})
}
