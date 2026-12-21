import assert from "node:assert/strict"
import { MemoryStore, WorkEngine } from "../src/index.js"

/**
 * The world of the rename tests: a task with two checks, a body, a note and a comment on
 * the second check. The data is invented and the store is in memory.
 */

/** The task of the tests: two checks, a body, a note and a comment on the second check. */
export async function taskWithChecks(store: MemoryStore): Promise<string> {
  const work = new WorkEngine(store)
  const created = await work.createTask({
    title: "A task with two checks",
    project: "demo",
    body: "The body of the task.",
    verification: [{ check: "the first check" }, { check: "the second check" }],
  })
  assert.ok(created.value, created.detail)
  await work.updateVerification({
    taskId: created.value.id,
    index: 2,
    status: "passed",
    comment: "the evidence of the second check",
  })
  await work.addTaskNote({ taskId: created.value.id, text: "a note of the task" })
  return created.value.id
}

/** The stored task, read back from the store. */
export async function storedTask(store: MemoryStore, taskId: string) {
  const task = (await store.getTask(taskId))?.value
  assert.ok(task, `task ${taskId} is in the store`)
  return task
}
