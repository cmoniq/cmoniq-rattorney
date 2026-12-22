import test from "node:test"
import assert from "node:assert/strict"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  SnapshotCache,
  StoreUnavailableError,
  type MessageRecord,
} from "../src/index.js"
import {
  AT,
  REPO,
  SESSION,
  SERVICE_TOKEN,
  incident,
  ledger,
  makeClient,
  memory,
  message,
  portOf,
  scratchDir,
  startBoard,
  task,
} from "./offline-fixtures.js"
/**
 * Proves TST-RAT-128, TST-RAT-129, TST-RAT-130 — the system requirements whose proof this suite carries.
 */



test("an online read and write fill the cache and leave the outbox empty", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putMessage(message("msg:online:1", "the first prompt"))
  const doc = await store.getMessage("msg:online:1")
  assert.equal(doc?.value.prompt, "the first prompt")
  assert.ok(doc?.rev, "the read delivered the revision the next write rests on")

  // The snapshot holds the record: the cache is filled on the way.
  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  const docs = snapshot.readDocs<MessageRecord>("requests")
  assert.ok(docs.has("msg:online:1"))
  assert.equal(docs.get("msg:online:1")?.rev, doc?.rev)
  // Nothing is queued: the board took every write.
  assert.equal(store.outbox.list().length, 0)
})

test("an outage serves the reads from the cache and queues the writes of all five databases", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  // The online phase: the cache is filled.
  await store.putMessage(message("msg:online:1", "the first prompt"))
  await store.putTask(task("task:offline:1"))
  await store.putIncident(incident("inc:offline:1"))
  await store.putMemory(memory("mem_2026-12-02_the-first-rule"))
  await server.close()

  // The outage: the reads answer from the cache.
  const doc = await store.getMessage("msg:online:1")
  assert.equal(doc?.value.prompt, "the first prompt")
  assert.equal((await store.listAllMessages({})).length, 1)
  assert.equal((await store.listTasks()).length, 1)
  assert.equal((await store.listIncidents()).length, 1)
  assert.equal((await store.listMemories()).length, 1)

  // A record the cache does not hold is unknown - the cache does not guess.
  await assert.rejects(() => store.getMessage("msg:unknown:1"), StoreUnavailableError)

  // The writes wait in the outbox, one file per record.
  await store.putMessage(message("msg:offline:1", "written while the board was down"))
  await store.putTask(task("task:offline:2"))
  await store.putIncident(incident("inc:offline:2"))
  await store.putMemory(memory("mem_2026-12-02_the-second-rule"))
  await store.recordApprovedCommit(ledger("sha-offline"))

  // The queued write lies on top of the snapshot: the checkout reads what it wrote.
  const queued = await store.getMessage("msg:offline:1")
  assert.equal(queued?.value.prompt, "written while the board was down")
  const listing = await store.listAllMessages({})
  assert.equal(listing.length, 2, "the listing holds the cached record and the queued one")
  assert.ok(
    listing.some((record) => record.id === "msg:offline:1"),
    "the queued write is part of the listing",
  )

  const entries = store.outbox.list()
  assert.equal(entries.length, 5)
  assert.deepEqual(
    [...new Set(entries.map((entry) => entry.db))].sort(),
    ["approvals", "incidents", "memories", "requests", "tasks"],
  )
  assert.ok(
    entries.every((entry) => entry.state === "pending"),
    "every queued write waits for the board",
  )

  // The board comes back and the sync hands the queued writes over.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync({ repoKeys: [REPO] })
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.rejected, 0)

  // The board holds every offline write.
  const messages = await board.listAllMessages({})
  assert.ok(
    messages.some((record) => record.id === "msg:offline:1"),
    "the offline message reached the board",
  )
  assert.ok(
    (await board.listTasks()).some((doc) => doc.value.id === "task:offline:2"),
    "the offline task reached the board",
  )
  assert.ok(
    (await board.listIncidents()).some((doc) => doc.value.id === "inc:offline:2"),
    "the offline incident reached the board",
  )
  assert.ok(
    (await board.listMemories()).some((doc) => doc.value.id === "mem_2026-12-02_the-second-rule"),
    "the offline memory reached the board",
  )
  assert.ok(
    (await board.listApprovedCommits(REPO)).some((entry) => entry.sha === "sha-offline"),
    "the offline ledger entry reached the board",
  )

  // The outbox is empty: every write is on the board now.
  assert.equal(store.outbox.list().length, 0)
})

test("the sync pulls what the board holds and is idempotent", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putMessage(message("msg:online:1", "the first prompt"))
  await server.close()
  await store.putMessage(message("msg:offline:1", "written while the board was down"))
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const first = await store.sync({ repoKeys: [REPO] })
  assert.equal(first.outcomes.filter((outcome) => outcome.state === "written").length, 1)

  // Another session writes to the board while this client is away.
  await board.putMessage(message("msg:other:1", "written by another session"))

  // The second sync pulls it and hands nothing over - the outbox is empty.
  const second = await store.sync({ repoKeys: [REPO] })
  assert.equal(second.outcomes.length, 0)
  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  assert.ok(
    snapshot.readDocs<MessageRecord>("requests").has("msg:other:1"),
    "the pull took what the board holds",
  )

  // The board holds each record once: a second sync changes nothing.
  const messages = await board.listAllMessages({})
  assert.equal(messages.length, 3)
  const revBefore = (await board.getMessage("msg:offline:1"))?.rev
  const third = await store.sync({ repoKeys: [REPO] })
  assert.equal(third.outcomes.length, 0)
  assert.equal((await board.getMessage("msg:offline:1"))?.rev, revBefore)
})

test("several changes of one record never conflict with each other", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putMessage(message("msg:many:1", "the first version"))
  const rev = (await store.getMessage("msg:many:1"))?.rev
  assert.ok(rev)
  await server.close()

  // Three changes of the same record while the board is down.
  await store.putMessageIfMatch(message("msg:many:1", "the second version"), rev)
  await store.putMessageIfMatch(message("msg:many:1", "the third version"), rev)
  await store.putMessageIfMatch(message("msg:many:1", "the fourth version"), rev)

  // One entry holds the latest content and the revision it started from.
  const entries = store.outbox.list()
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.base, rev)
  assert.equal((entries[0]?.latest as MessageRecord).prompt, "the fourth version")

  // The sync writes it once: the changes of one record do not conflict with each other.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync({ repoKeys: [] })
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 1)
  assert.equal(report.outcomes[0]?.state, "written")
  assert.equal((await board.getMessage("msg:many:1"))?.value.prompt, "the fourth version")
})

test("a session that starts during the outage reads the records the other sessions saved", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const first = makeClient(server.url, cacheDir, { value: Date.now() })

  // The first session saves a record while the board is up.
  await first.putMessage(message("msg:saved:1", "saved before the outage"))
  await server.close()

  // A second session starts during the outage - a new worktree of the same service.
  const second = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: server.url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    checkoutKey: "another-checkout",
    sessionId: "ses_other",
  })
  const doc = await second.getMessage("msg:saved:1")
  assert.equal(doc?.value.prompt, "saved before the outage", "the new session reads the saved record")
  // The snapshot is shared by the checkouts of the service, the outbox is not.
  assert.equal(second.layout.snapshotDir, first.layout.snapshotDir)
  assert.notEqual(second.layout.checkoutDir, first.layout.checkoutDir)
  assert.equal(second.outbox.list().length, 0)
})

test("the sync hands the queued writes to the board in the order they were made", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await server.close()

  // Two records of two databases, queued in a known order.
  await store.putTask(task("task:order:2"))
  await store.putMessage(message("msg:order:1", "written after the task"))

  const queued = store.outbox.list()
  assert.deepEqual(
    queued.map((entry) => entry.recordId),
    ["task:order:2", "msg:order:1"],
    "the outbox keeps the order of the writes across the databases",
  )

  // The board comes back and the replay keeps that order.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store.sync({ repoKeys: [] })
  assert.deepEqual(
    report.outcomes.map((outcome) => outcome.recordId),
    ["task:order:2", "msg:order:1"],
    "the replay hands the writes over in the order they were made",
  )
  assert.deepEqual(
    report.outcomes.map((outcome) => outcome.state),
    ["written", "written"],
    "both writes reach the board",
  )
})

test("sync writes the requests snapshot once, preserves revisions, and refreshes only changed messages", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  for (let i = 1; i <= 12; i++) {
    await board.putMessage(message(`msg:bulk:${i}`, `prompt ${i}`))
  }
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  let requestWrites = 0
  let requestPuts = 0
  const origWriteDocs = SnapshotCache.prototype.writeDocs
  const origPutDoc = SnapshotCache.prototype.putDoc
  SnapshotCache.prototype.writeDocs = function (db, docs, pulledAt) {
    if (db === "requests") requestWrites++
    return origWriteDocs.call(this, db, docs, pulledAt)
  }
  SnapshotCache.prototype.putDoc = function (db, id, value, rev) {
    if (db === "requests") requestPuts++
    return origPutDoc.call(this, db, id, value, rev)
  }
  const fetchedIds: string[] = []
  const origGetMessage = board.getMessage.bind(board)
  board.getMessage = async (id) => {
    fetchedIds.push(id)
    return await origGetMessage(id)
  }
  t.after(() => {
    SnapshotCache.prototype.writeDocs = origWriteDocs
    SnapshotCache.prototype.putDoc = origPutDoc
  })

  // First sync on a cold cache fills all 12 revisions in memory and writes requests.json once.
  await store.sync({ repoKeys: [] })
  assert.equal(requestPuts, 0, "fillRevisions never rewrites requests.json per message")
  assert.equal(requestWrites, 1, "pull writes requests.json exactly once")
  assert.equal(fetchedIds.length, 12, "cold pull learns revisions for all 12 messages")

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  const firstDocs = snapshot.readDocs<MessageRecord>("requests")
  assert.equal(firstDocs.size, 12)
  for (let i = 1; i <= 12; i++) {
    assert.ok(firstDocs.get(`msg:bulk:${i}`)?.rev, `msg:bulk:${i} keeps its rev after sync`)
  }

  // Second sync with no board changes reuses every cached rev without fetching any message.
  fetchedIds.length = 0
  requestWrites = 0
  await store.sync({ repoKeys: [] })
  assert.equal(fetchedIds.length, 0, "warm pull skips getMessage when records are unchanged")
  assert.equal(requestWrites, 1)

  // Updating one message on the board refreshes only that message's rev on the next sync.
  const oldRev = firstDocs.get("msg:bulk:3")?.rev
  await board.putMessageIfMatch(message("msg:bulk:3", "updated prompt 3"), oldRev)
  fetchedIds.length = 0
  await store.sync({ repoKeys: [] })
  assert.deepEqual(fetchedIds, ["msg:bulk:3"])
  const updatedRev = snapshot.readDocs<MessageRecord>("requests").get("msg:bulk:3")?.rev
  assert.ok(updatedRev && updatedRev !== oldRev, "changed message gets the new board rev")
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

  // Board comes back for point writes, but bulk listTasks fails (e.g., 5s timeout on a huge DB).
  board.listTasks = async () => {
    throw new Error("simulated bulk listTasks timeout")
  }
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  await assert.rejects(() => store.sync({ repoKeys: [] }), StoreUnavailableError)
  // Despite the bulk pull failure, the queued task already drained to the board and left the outbox.
  assert.ok(await board.getTask("task:replay-first:1"))
  assert.equal(store.outbox.list().length, 0)
})
