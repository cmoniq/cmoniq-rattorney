import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { storedTask, taskWithChecks } from "./verification-rename-fixture.js"

/**
 * The engine of the rename of a done-when check.
 *
 * The text of a check is the name of the item: the rename gives the item a new name and
 * leaves everything else alone - its state, its comment, the notes of the task and its
 * body. A new text that another check of the task already carries is refused, and so is
 * a write of a session that does not hold the claim.
 */

test("the engine renames a check and keeps its state and its comment", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const work = new WorkEngine(store)

  const res = await work.renameVerification({ taskId, index: 2, newCheck: "the renamed check" })
  assert.equal(res.ok, true, res.detail)
  assert.equal(res.value?.verification[1].check, "the renamed check")
  assert.equal(res.value?.verification[1].status, "passed")
  assert.equal(res.value?.verification[1].comment, "the evidence of the second check")
  assert.equal(res.value?.verification[0].check, "the first check")
  assert.equal(res.value?.body, "The body of the task.")
  assert.equal(res.value?.notes.length, 1)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[1].check, "the renamed check")
})

test("the engine renames a check by its exact text", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const work = new WorkEngine(store)

  const res = await work.renameVerification({
    taskId,
    check: "the first check",
    newCheck: "the first check, corrected",
  })
  assert.equal(res.ok, true, res.detail)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check, corrected")
  assert.equal(task.verification[1].check, "the second check")
})

test("the engine refuses a new text that another check of the task carries", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const work = new WorkEngine(store)

  const res = await work.renameVerification({ taskId, index: 1, newCheck: "the second check" })
  assert.equal(res.ok, false)
  assert.equal(res.reason, "invalid-target")

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check")
  assert.equal(task.verification[1].check, "the second check")
})

test("the engine refuses an empty new text", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const work = new WorkEngine(store)

  const res = await work.renameVerification({ taskId, index: 1, newCheck: "   " })
  assert.equal(res.ok, false)
  assert.equal(res.reason, "invalid-target")

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check")
})

test("the engine refuses the rename of a task that does not exist", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)

  const res = await work.renameVerification({
    taskId: "task:there-is-no-such-task",
    index: 1,
    newCheck: "a new text",
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, "not-found")
})

test("the engine refuses the rename of a task whose claim was replaced", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const work = new WorkEngine(store)
  const first = new Date("2026-12-01T10:00:00.000Z")
  const later = new Date("2026-12-01T11:00:00.000Z")
  await work.claimTask({ taskId, sessionId: "ses_first", now: first })
  // The lease of the first session ran out: the task is claimed again.
  await work.claimTask({ taskId, sessionId: "ses_second", now: later })

  const other = await work.renameVerification({
    taskId,
    index: 1,
    newCheck: "a new text",
    sessionId: "ses_first",
    attempt: 1,
    now: later,
  })
  assert.equal(other.ok, false)
  assert.equal(other.reason, "fenced")

  const stale = await work.renameVerification({
    taskId,
    index: 1,
    newCheck: "a new text",
    sessionId: "ses_second",
    attempt: 1,
    now: later,
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.reason, "fenced")

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check")
})
