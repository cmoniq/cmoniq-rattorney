import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, outboxKey, runCli, type Task } from "../src/index.js"
import { makeClient, portOf, scratchDir, startBoard, task } from "./offline-fixtures.js"
import { captureStreams } from "./cli-capture.js"

/**
 * Proves TST-RAT-131 — conflict parking and resolution for shared work items (`tasks`,
 * `incidents`, `memories`).
 */

function taskWithTitle(id: string, title: string): Task {
  return { ...task(id), title }
}

test("a divergent edit is parked with both versions and never overwrites the board", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(taskWithTitle("task:conflict:1", "the first version"))
  const rev = (await store.getTask("task:conflict:1"))?.rev
  assert.ok(rev, "the client read the revision of the record")

  await server.close()
  await store.putTaskIfMatch(taskWithTitle("task:conflict:1", "the client's version"), rev)
  await board.putTaskIfMatch(taskWithTitle("task:conflict:1", "the other version"), rev)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync()
  assert.equal(report.parked, 1)
  const parked = report.outcomes.find((outcome) => outcome.state === "parked")
  assert.equal(parked?.recordId, "task:conflict:1")

  const onBoard = await board.getTask("task:conflict:1")
  assert.equal(onBoard?.value.title, "the other version")

  const conflicts = store.listConflicts()
  assert.equal(conflicts.length, 1)
  const entry = conflicts[0]!
  assert.equal(entry.state, "parked")
  assert.equal(entry.base, rev)
  assert.ok(entry.conflict?.boardRev, "the conflict names the revision of the board")
  assert.equal((entry.conflict?.boardValue as Task).title, "the other version")
  assert.equal((entry.conflict?.refusedValue as Task).title, "the client's version")

  const health = await store.health()
  assert.equal(health.offline?.parkedConflicts, 1)
})

test("a parked conflict can be resolved in favour of the board", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(taskWithTitle("task:conflict:1", "the first version"))
  const rev = (await store.getTask("task:conflict:1"))?.rev
  assert.ok(rev)
  await server.close()
  await store.putTaskIfMatch(taskWithTitle("task:conflict:1", "the client's version"), rev)
  await board.putTaskIfMatch(taskWithTitle("task:conflict:1", "the other version"), rev)
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  await store.sync()

  const key = outboxKey("tasks", "task:conflict:1")
  const result = await store.resolveConflict(key, "board")
  assert.equal(result.ok, true)
  assert.equal(store.listConflicts().length, 0)
  assert.equal((await board.getTask("task:conflict:1"))?.value.title, "the other version")
})

test("a parked conflict can be resolved in favour of the client", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(taskWithTitle("task:conflict:1", "the first version"))
  const rev = (await store.getTask("task:conflict:1"))?.rev
  assert.ok(rev)
  await server.close()
  await store.putTaskIfMatch(taskWithTitle("task:conflict:1", "the client's version"), rev)
  await board.putTaskIfMatch(taskWithTitle("task:conflict:1", "the other version"), rev)
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  await store.sync()

  const key = outboxKey("tasks", "task:conflict:1")
  const result = await store.resolveConflict(key, "client")
  assert.equal(result.ok, true)
  assert.equal(store.listConflicts().length, 0)
  assert.equal((await board.getTask("task:conflict:1"))?.value.title, "the client's version")
})

test("a write the board already holds is not a conflict", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()
  await store.putTask(taskWithTitle("task:same:1", "the same content"))
  await board.putTask(taskWithTitle("task:same:1", "the same content"))
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const report = await store.sync()
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes[0]?.state, "already-applied")
  assert.equal(store.outbox.list().length, 0)
})

test("the CLI runs the sync and names the conflicts that wait for a decision", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(taskWithTitle("task:conflict:1", "the first version"))
  const rev = (await store.getTask("task:conflict:1"))?.rev
  assert.ok(rev)
  await server.close()
  await store.putTaskIfMatch(taskWithTitle("task:conflict:1", "the client's version"), rev)
  await board.putTaskIfMatch(taskWithTitle("task:conflict:1", "the other version"), rev)
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const capture = captureStreams()
  t.after(() => capture.restore())

  const syncCode = await runCli(["sync"], store)
  assert.equal(syncCode, 1)
  assert.ok(
    capture.stdout.some((line) => line.includes("parked tasks/task%3Aconflict%3A1")),
    `the sync named the conflict:\n${capture.stdout.join("")}`,
  )

  capture.stdout.length = 0
  const listCode = await runCli(["conflict", "list"], store)
  assert.equal(listCode, 1)
  assert.ok(
    capture.stdout.some((line) => line.includes("tasks/task%3Aconflict%3A1")),
    `the conflict list named the conflict:\n${capture.stdout.join("")}`,
  )

  capture.stdout.length = 0
  const resolveCode = await runCli(
    ["conflict", "resolve", "--id", outboxKey("tasks", "task:conflict:1"), "--keep", "board"],
    store,
  )
  assert.equal(resolveCode, 0)
  assert.equal(store.listConflicts().length, 0)
  assert.equal((await board.getTask("task:conflict:1"))?.value.title, "the other version")
})

test("D15: a change written to the outbox while a sync is in flight is not lost", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()

  await store.putTask(taskWithTitle("task:inflight:1", "version 1"))
  const v1Entry = store.outbox.get("tasks", "task:inflight:1")
  assert.ok(v1Entry)

  let injected = false
  const origPut = board.putTaskIfMatch.bind(board)
  board.putTaskIfMatch = async (rec, expectedRev) => {
    const res = await origPut(rec, expectedRev)
    if (!injected && rec.id === "task:inflight:1") {
      injected = true
      const current = store.outbox.get("tasks", "task:inflight:1")
      if (current) {
        store.outbox.put({
          ...current,
          latest: taskWithTitle("task:inflight:1", "version 2 (during sync)"),
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        })
      }
    }
    return res
  }

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const report1 = await store.sync()
  assert.equal(report1.outcomes[0]?.state, "written")
  assert.equal(report1.parked, 0)
  const afterFirst = await board.getTask("task:inflight:1")
  assert.equal(afterFirst?.value.title, "version 1")

  const stillPending = store.outbox.get("tasks", "task:inflight:1")
  assert.ok(stillPending, "the concurrent write during sync must stay in the outbox")
  assert.equal(stillPending.state, "pending")
  assert.equal(stillPending.sent, undefined)
  assert.equal(stillPending.base, afterFirst?.rev, "base advances to the newly written board rev")
  assert.equal((stillPending.latest as Task).title, "version 2 (during sync)")

  const report2 = await store.sync()
  assert.equal(report2.outcomes[0]?.state, "written")
  assert.equal(report2.parked, 0)
  assert.equal(store.outbox.list().length, 0)
  assert.equal((await board.getTask("task:inflight:1"))?.value.title, "version 2 (during sync)")
})
