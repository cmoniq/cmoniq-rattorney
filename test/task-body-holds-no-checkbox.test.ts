import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"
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
