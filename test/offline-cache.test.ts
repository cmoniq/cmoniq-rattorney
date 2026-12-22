import test from "node:test"
import assert from "node:assert/strict"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  SnapshotCache,
  StoreUnavailableError,
  type Task,
} from "../src/index.js"
import {
  SERVICE_TOKEN,
  incident,
  makeClient,
  memory,
  portOf,
  scratchDir,
  startBoard,
  task,
} from "./offline-fixtures.js"

/**
 * Proves TST-RAT-128, TST-RAT-129, TST-RAT-130 — shared work-item offline caching (`tasks`,
 * `incidents`, `memories`), outbox queuing, creation-order replay, and snapshot refresh.
 */

test("an online read and write fill the cache and leave the outbox empty", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putTask(task("task:online:1"))
  const doc = await store.getTask("task:online:1")
  assert.equal(doc?.value.title, "the offline task")
  assert.ok(doc?.rev, "the read delivered the revision the next write rests on")

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  const docs = snapshot.readDocs<Task>("tasks")
  assert.ok(docs.has("task:online:1"))
  assert.equal(docs.get("task:online:1")?.rev, doc?.rev)
  assert.equal(store.outbox.list().length, 0)
})

test("an outage serves shared work items from the cache and queues writes across tasks, incidents, and memories", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putTask(task("task:offline:1"))
  await store.putIncident(incident("inc:offline:1"))
  await store.putMemory(memory("mem_2026-12-02_the-first-rule"))
  await server.close()

  const doc = await store.getTask("task:offline:1")
  assert.equal(doc?.value.title, "the offline task")
  assert.equal((await store.listTasks()).length, 1)
  assert.equal((await store.listIncidents()).length, 1)
  assert.equal((await store.listMemories()).length, 1)

  // A record the cache does not hold is unknown - the cache does not guess.
  await assert.rejects(() => store.getTask("task:unknown:1"), StoreUnavailableError)

  // Writes wait in the outbox, one file per record.
  await store.putTask({ ...task("task:offline:2"), title: "written while the board was down" })
  await store.putIncident(incident("inc:offline:2"))
  await store.putMemory(memory("mem_2026-12-02_the-second-rule"))

  const queued = await store.getTask("task:offline:2")
  assert.equal(queued?.value.title, "written while the board was down")
  const listing = await store.listTasks()
  assert.equal(listing.length, 2, "the listing holds the cached record and the queued one")
  assert.ok(listing.some((entry) => entry.value.id === "task:offline:2"))

  const entries = store.outbox.list()
  assert.equal(entries.length, 3)
  assert.deepEqual([...new Set(entries.map((entry) => entry.db))].sort(), ["incidents", "memories", "tasks"])
  assert.ok(entries.every((entry) => entry.state === "pending"))

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync()
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.rejected, 0)

  assert.ok((await board.listTasks()).some((d) => d.value.id === "task:offline:2"))
  assert.ok((await board.listIncidents()).some((d) => d.value.id === "inc:offline:2"))
  assert.ok((await board.listMemories()).some((d) => d.value.id === "mem_2026-12-02_the-second-rule"))
  assert.equal(store.outbox.list().length, 0)
})

test("the sync pulls what the board holds and is idempotent", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putTask(task("task:online:1"))
  await server.close()
  await store.putTask({ ...task("task:offline:1"), title: "written while the board was down" })
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const first = await store.sync()
  assert.equal(first.outcomes.filter((outcome) => outcome.state === "written").length, 1)

  await board.putTask({ ...task("task:other:1"), title: "written by another session" })

  const second = await store.sync()
  assert.equal(second.outcomes.length, 0)
  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:other:1"), "the pull took what the board holds")

  assert.equal((await board.listTasks()).length, 3)
  const revBefore = (await board.getTask("task:offline:1"))?.rev
  const third = await store.sync()
  assert.equal(third.outcomes.length, 0)
  assert.equal((await board.getTask("task:offline:1"))?.rev, revBefore)
})

test("several changes of one record never conflict with each other", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask({ ...task("task:many:1"), title: "the first version" })
  const rev = (await store.getTask("task:many:1"))?.rev
  assert.ok(rev)
  await server.close()

  await store.putTaskIfMatch({ ...task("task:many:1"), title: "the second version" }, rev)
  await store.putTaskIfMatch({ ...task("task:many:1"), title: "the third version" }, rev)
  await store.putTaskIfMatch({ ...task("task:many:1"), title: "the fourth version" }, rev)

  const entries = store.outbox.list()
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.base, rev)
  assert.equal((entries[0]?.latest as Task).title, "the fourth version")

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync()
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 1)
  assert.equal(report.outcomes[0]?.state, "written")
  assert.equal((await board.getTask("task:many:1"))?.value.title, "the fourth version")
})

test("a second client that starts during the outage shares the service snapshot and outbox", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const first = makeClient(server.url, cacheDir, { value: Date.now() })

  await first.putTask({ ...task("task:saved:1"), title: "saved before the outage" })
  await server.close()

  const second = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: "ses_other",
  })
  const doc = await second.getTask("task:saved:1")
  assert.equal(doc?.value.title, "saved before the outage", "the new session reads the saved record")
  assert.equal(second.layout.snapshotDir, first.layout.snapshotDir)
  assert.equal(second.layout.outboxDir, first.layout.outboxDir)
  assert.equal(second.outbox.list().length, 0)
})

test("the sync hands queued writes to the board in the order they were made", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()

  await store.putTask(task("task:order:2"))
  await store.putIncident(incident("inc:order:1"))

  const queued = store.outbox.list()
  assert.deepEqual(
    queued.map((entry) => entry.recordId),
    ["task:order:2", "inc:order:1"],
  )

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync()
  assert.deepEqual(
    report.outcomes.map((outcome) => outcome.recordId),
    ["task:order:2", "inc:order:1"],
  )
  assert.deepEqual(
    report.outcomes.map((outcome) => outcome.state),
    ["written", "written"],
  )
})

test("sync replays queued writes before bulk snapshot pull so a pull outage never strands the outbox", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()
  await store.putTask(task("task:replay-first:1"))
  assert.equal(store.outbox.list().length, 1)

  board.listTasks = async () => {
    throw new Error("simulated bulk listTasks timeout")
  }
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  await assert.rejects(() => store.sync(), StoreUnavailableError)
  assert.ok(await board.getTask("task:replay-first:1"))
  assert.equal(store.outbox.list().length, 0)
})
