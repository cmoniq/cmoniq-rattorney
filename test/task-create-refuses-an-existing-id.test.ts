import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { makeClient, scratchDir, startBoard } from "./offline-fixtures.js"
/**
 * The defect of inc:2026-12-08-task-create-overwrites-an-existing-task-of-the-same-id-and-drops-its-history:
 * while the board was down, `task create` replaced a task of the same id and dropped its notes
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

test("create refuses an id that exists while the board is down", async (t) => {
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
