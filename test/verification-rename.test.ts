import test from "node:test"
import assert from "node:assert/strict"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import { runCliCapture, parseMarkedJson } from "./work-cli-helpers.js"
import { storedTask, taskWithChecks } from "./verification-rename-fixture.js"

/**
 * The rename of a done-when check.
 *
 * The text of a check is the name of the item: a check that says the wrong thing can be
 * renamed. The rename touches nothing else - the status of the check, its comment, the
 * notes of the task and its body stay as they are. A new text that another check of the
 * same task already carries is refused: two items with one name cannot be told apart.
 *
 * The data is invented and the store is in memory.
 */

test("the command line renames a check and keeps its status and its comment", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const renamed = await runCliCapture(
    [
      "task",
      "rename-check",
      taskId,
      "--index",
      "2",
      "--new-check",
      "the renamed check",
      "--session",
      "ses_cli",
    ],
    store,
  )
  assert.equal(renamed.code, 0, renamed.err)
  // The summary of a task carries the counts of its checklist, not the texts.
  assert.match(renamed.out, /"total": 2/)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[1].check, "the renamed check", "the text changed")
  assert.equal(task.verification[1].status, "passed", "the status stayed")
  assert.equal(task.verification[1].comment, "the evidence of the second check", "the comment stayed")
  assert.equal(task.verification[0].check, "the first check", "the other check stayed")
  assert.equal(task.body, "The body of the task.", "the body stayed")
  assert.equal(task.notes.length, 1, "the notes stayed")
})

test("the command line renames a check by its exact text", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const renamed = await runCliCapture(
    [
      "task",
      "rename-check",
      taskId,
      "--check",
      "the first check",
      "--new-check",
      "the first check, corrected",
      "--session",
      "ses_cli",
    ],
    store,
  )
  assert.equal(renamed.code, 0, renamed.err)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check, corrected")
  assert.equal(task.verification[1].check, "the second check")
})

test("the command line refuses a new text that another check of the task carries", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const refused = await runCliCapture(
    [
      "task",
      "rename-check",
      taskId,
      "--index",
      "1",
      "--new-check",
      "the second check",
      "--session",
      "ses_cli",
    ],
    store,
  )
  assert.equal(refused.code, 1, refused.out)
  assert.match(refused.err, /the second check/)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check", "the task keeps its checks")
  assert.equal(task.verification[1].check, "the second check")
})

test("the command line refuses an empty new text", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const refused = await runCliCapture(
    ["task", "rename-check", taskId, "--index", "1", "--new-check", "   ", "--session", "ses_cli"],
    store,
  )
  assert.equal(refused.code, 1, refused.out)
  assert.match(refused.err, /empty/)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check")
})

test("the command line names the check by its index or by its text, not by both and not by neither", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const both = await runCliCapture(
    [
      "task",
      "rename-check",
      taskId,
      "--index",
      "1",
      "--check",
      "the first check",
      "--new-check",
      "a new text",
      "--session",
      "ses_cli",
    ],
    store,
  )
  assert.equal(both.code, 2, both.out)

  const neither = await runCliCapture(
    ["task", "rename-check", taskId, "--new-check", "a new text", "--session", "ses_cli"],
    store,
  )
  assert.equal(neither.code, 2, neither.out)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check")
})

test("the command line refuses the rename of a task that another session holds", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)

  const claimed = await runCliCapture(["task", "claim", taskId, "--session", "ses_holder"], store)
  assert.equal(claimed.code, 0, claimed.err)

  const refused = await runCliCapture(
    [
      "task",
      "rename-check",
      taskId,
      "--index",
      "1",
      "--new-check",
      "a new text",
      "--session",
      "ses_other",
    ],
    store,
  )
  assert.equal(refused.code, 1, refused.out)
  assert.match(refused.err, /ses_holder/)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[0].check, "the first check")
})

test("the MCP tool renames a check of a task", async () => {
  const store = new MemoryStore()
  const taskId = await taskWithChecks(store)
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mcp_work",
    warn: () => {},
  }

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "update_task",
        arguments: { id: taskId, verification: { index: 2, newCheck: "the renamed check" } },
      },
    },
    deps,
  )
  assert.ok(res, "the handler answered")
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  assert.doesNotMatch(result.content?.[0]?.text ?? "", /could not be updated/)

  const task = await storedTask(store, taskId)
  assert.equal(task.verification[1].check, "the renamed check", "the text changed")
  assert.equal(task.verification[1].status, "passed", "the status stayed")
  assert.equal(task.verification[1].comment, "the evidence of the second check", "the comment stayed")
})
