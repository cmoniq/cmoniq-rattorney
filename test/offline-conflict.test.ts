import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, outboxKey, runCli, type MessageRecord } from "../src/index.js"
import {
  AT,
  REPO,
  SESSION,
  SERVICE_TOKEN,
  makeClient,
  message,
  portOf,
  scratchDir,
  startBoard,
} from "./offline-fixtures.js"
import { captureStreams } from "./cli-capture.js"
/**
 * Proves TST-RAT-131 — the system requirements whose proof this suite carries.
 */



test("a divergent edit is parked with both versions and never overwrites the board", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  // The record is on the board, and the client knows its revision.
  await board.putMessage(message("msg:conflict:1", "the first version"))
  const rev = (await store.getMessage("msg:conflict:1"))?.rev
  assert.ok(rev, "the client read the revision of the record")

  await server.close()

  // The client changes the record while the board is down.
  await store.putMessageIfMatch(message("msg:conflict:1", "the client's version"), rev)

  // Another writer changes the same record on the board.
  await board.putMessageIfMatch(message("msg:conflict:1", "the other version"), rev)

  // The board comes back: the replay rests on a revision that is stale.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync({ repoKeys: [REPO] })
  assert.equal(report.parked, 1)
  const parked = report.outcomes.find((outcome) => outcome.state === "parked")
  assert.equal(parked?.recordId, "msg:conflict:1")

  // The board still holds the other writer's version: no silent overwrite.
  const onBoard = await board.getMessage("msg:conflict:1")
  assert.equal(onBoard?.value.prompt, "the other version")

  // The conflict waits with both versions, the base and the board's revision.
  const conflicts = store.listConflicts()
  assert.equal(conflicts.length, 1)
  const entry = conflicts[0]!
  assert.equal(entry.state, "parked")
  assert.equal(entry.base, rev)
  assert.ok(entry.conflict?.boardRev, "the conflict names the revision of the board")
  assert.equal((entry.conflict?.boardValue as MessageRecord).prompt, "the other version")
  assert.equal((entry.conflict?.refusedValue as MessageRecord).prompt, "the client's version")

  // The health output names the degradation.
  const health = await store.health()
  assert.equal(health.offline?.parkedConflicts, 1)
})

test("a parked conflict can be resolved in favour of the board", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putMessage(message("msg:conflict:1", "the first version"))
  const rev = (await store.getMessage("msg:conflict:1"))?.rev
  assert.ok(rev)
  await server.close()
  await store.putMessageIfMatch(message("msg:conflict:1", "the client's version"), rev)
  await board.putMessageIfMatch(message("msg:conflict:1", "the other version"), rev)
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  await store.sync({ repoKeys: [REPO] })

  const key = outboxKey("requests", "msg:conflict:1")
  const result = await store.resolveConflict(key, "board")
  assert.equal(result.ok, true)
  assert.equal(store.listConflicts().length, 0)
  assert.equal(
    (await board.getMessage("msg:conflict:1"))?.value.prompt,
    "the other version",
    "the board's version stands",
  )
})

test("a parked conflict can be resolved in favour of the client", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putMessage(message("msg:conflict:1", "the first version"))
  const rev = (await store.getMessage("msg:conflict:1"))?.rev
  assert.ok(rev)
  await server.close()
  await store.putMessageIfMatch(message("msg:conflict:1", "the client's version"), rev)
  await board.putMessageIfMatch(message("msg:conflict:1", "the other version"), rev)
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  await store.sync({ repoKeys: [REPO] })

  // The refused write lands with the revision the board holds now.
  const key = outboxKey("requests", "msg:conflict:1")
  const result = await store.resolveConflict(key, "client")
  assert.equal(result.ok, true)
  assert.equal(store.listConflicts().length, 0)
  assert.equal(
    (await board.getMessage("msg:conflict:1"))?.value.prompt,
    "the client's version",
    "the refused write was written with the board's revision",
  )
})

test("a write the board already holds is not a conflict", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()
  // The client writes a record while the board is down.
  await store.putMessage(message("msg:same:1", "the same content"))
  // Another session writes the very same record.
  await board.putMessage(message("msg:same:1", "the same content"))
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  // The board refuses the write - but the version it holds is the one the client sent:
  // the answer was lost, not the write.
  const report = await store.sync({ repoKeys: [REPO] })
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

  await board.putMessage(message("msg:conflict:1", "the first version"))
  const rev = (await store.getMessage("msg:conflict:1"))?.rev
  assert.ok(rev)
  await server.close()
  await store.putMessageIfMatch(message("msg:conflict:1", "the client's version"), rev)
  await board.putMessageIfMatch(message("msg:conflict:1", "the other version"), rev)
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const capture = captureStreams()
  t.after(() => {
    capture.restore()
  })

  // The sync reports the conflict and asks for a decision.
  const syncCode = await runCli(["sync"], store)
  assert.equal(syncCode, 1)
  assert.ok(
    capture.stdout.some((line) => line.includes("parked requests/msg%3Aconflict%3A1")),
    `the sync named the conflict:\n${capture.stdout.join("")}`,
  )

  // The conflict command lists it.
  capture.stdout.length = 0
  const listCode = await runCli(["conflict", "list"], store)
  assert.equal(listCode, 1)
  assert.ok(
    capture.stdout.some((line) => line.includes("requests/msg%3Aconflict%3A1")),
    `the conflict list named the conflict:\n${capture.stdout.join("")}`,
  )

  // The resolution decides: the board's version stands.
  capture.stdout.length = 0
  const resolveCode = await runCli(
    ["conflict", "resolve", "--id", outboxKey("requests", "msg:conflict:1"), "--keep", "board"],
    store,
  )
  assert.equal(resolveCode, 0)
  assert.equal(store.listConflicts().length, 0)
  assert.equal((await board.getMessage("msg:conflict:1"))?.value.prompt, "the other version")
})

test("D15: a change written to the outbox while a sync is in flight is not lost", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()

  // Queue version 1 while offline.
  await store.putMessage(message("msg:inflight:1", "version 1"))
  const v1Entry = store.outbox.get("requests", "msg:inflight:1")
  assert.ok(v1Entry)

  // While the board processes version 1, simulate a concurrent local write of version 2 into the outbox.
  let injected = false
  const origPut = board.putMessageIfMatch.bind(board)
  board.putMessageIfMatch = async (rec, expectedRev) => {
    const res = await origPut(rec, expectedRev)
    if (!injected && rec.id === "msg:inflight:1") {
      injected = true
      const current = store.outbox.get("requests", "msg:inflight:1")
      if (current) {
        store.outbox.put({
          ...current,
          latest: message("msg:inflight:1", "version 2 (during sync)"),
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        })
      }
    }
    return res
  }

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  // First sync writes version 1, detects version 2 in the outbox, keeps it pending with the new board rev.
  const report1 = await store.sync({ repoKeys: [REPO] })
  assert.equal(report1.outcomes[0]?.state, "written")
  assert.equal(report1.parked, 0)
  const afterFirst = await board.getMessage("msg:inflight:1")
  assert.equal(afterFirst?.value.prompt, "version 1")

  const stillPending = store.outbox.get("requests", "msg:inflight:1")
  assert.ok(stillPending, "the concurrent write during sync must stay in the outbox")
  assert.equal(stillPending.state, "pending")
  assert.equal(stillPending.sent, undefined)
  assert.equal(stillPending.base, afterFirst?.rev, "base advances to the newly written board rev")
  assert.equal((stillPending.latest as MessageRecord).prompt, "version 2 (during sync)")

  // Follow-up sync lands version 2 cleanly without a conflict.
  const report2 = await store.sync({ repoKeys: [REPO] })
  assert.equal(report2.outcomes[0]?.state, "written")
  assert.equal(report2.parked, 0)
  assert.equal(store.outbox.list().length, 0)
  assert.equal((await board.getMessage("msg:inflight:1"))?.value.prompt, "version 2 (during sync)")
})
