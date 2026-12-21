import test from "node:test"
import assert from "node:assert/strict"
import {
	handleRattorneyMcpRequest,
	MemoryStore,
	RequestContractEngine,
	WorkEngine,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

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
