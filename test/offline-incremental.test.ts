import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  CouchDBStore,
  MemoryStore,
  SnapshotCache,
  type ChangeDb,
  type ChangeFeed,
  type Incident,
  type Memory,
  type Store,
  type Task,
} from "../src/index.js"
import { startCouchdbFixture } from "./couchdb-fixture.js"
import { incident, makeClient, memory, scratchDir, SERVICE_TOKEN, startBoard, task } from "./offline-fixtures.js"

// --- offline-incremental.test.ts ---
{
/**
 * Proves the change feed of slice S5 (docs/offline-mode.md): the snapshot pulls the changes
 * since the cursor it holds, the tombstones remove the documents the remote server deleted, and a
 * board that does not know the feed falls back to the full pull.
 */

/** A board of an older release: it has every operation but the change feed. */
function withoutChangeFeed(board: MemoryStore): Store {
  return new Proxy(board, {
    get(target, prop, receiver) {
      if (prop === "changesSince") return undefined
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** The calls the remote server received for the change feed. */
interface FeedCall {
  db: ChangeDb
  since: string | undefined
  count: number
}

/** Watch the change feed of the remote server and remember what it was asked for. */
function watchFeed(board: MemoryStore): FeedCall[] {
  const calls: FeedCall[] = []
  const original = board.changesSince.bind(board)
  board.changesSince = async (db: ChangeDb, since: string | undefined): Promise<ChangeFeed> => {
    const feed = await original(db, since)
    calls.push({ db, since, count: feed.results.length })
    return feed
  }
  return calls
}

test("the service answers the change feed with the documents, the revisions, the tombstones and the cursor", async (t) => {
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())

  await board.putTask(task("task:feed:1"))
  const rev = (await board.getTask("task:feed:1"))?.rev
  assert.ok(rev)

  const ask = async (body: Record<string, unknown>) => {
    const res = await fetch(`${server.url}/store/changesSince`, {
      method: "POST",
      headers: { authorization: `Bearer ${SERVICE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as ChangeFeed }
  }

  const cold = await ask({ db: "tasks" })
  assert.equal(cold.status, 200)
  assert.ok(cold.body.cursor, "the feed names the cursor of the next pull")
  const first = cold.body.results.find((entry) => entry.id === "task:feed:1")
  assert.ok(first, "the feed carries the changed document")
  assert.equal(first.deleted, false)
  assert.equal(first.rev, rev, "the feed carries the revision of the remote server")
  assert.equal((first.doc as Task | undefined)?.title, "the offline task")

  // The cursor of the first pull starts the second one.
  const warm = await ask({ db: "tasks", since: cold.body.cursor })
  assert.equal(warm.status, 200)
  assert.equal(warm.body.results.length, 0, "nothing changed since the cursor")

  // A deletion travels as a tombstone.
  board.deleteDocument("tasks", "task:feed:1")
  const deleted = await ask({ db: "tasks", since: cold.body.cursor })
  const tombstone = deleted.body.results.find((entry) => entry.id === "task:feed:1")
  assert.ok(tombstone, "the feed carries the tombstone")
  assert.equal(tombstone.deleted, true)
  assert.equal(tombstone.doc, undefined, "a tombstone carries no document")
})

test("the service refuses a change feed for a database it does not know", async (t) => {
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())

  const res = await fetch(`${server.url}/store/changesSince`, {
    method: "POST",
    headers: { authorization: `Bearer ${SERVICE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ db: "requests" }),
  })
  assert.equal(res.status, 400)
})

test("the first pull takes the whole database and remembers the cursor of every database", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(task("task:cold:1"))
  await board.putIncident(incident("inc:cold:1"))
  await board.putMemory(memory("mem_2026-12-25_the-cold-pull"))

  const calls = watchFeed(board)
  const report = await store.sync()
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:cold:1"), "the pull took the task")
  assert.ok(snapshot.readDocs<Incident>("incidents").has("inc:cold:1"))
  assert.ok(snapshot.readDocs<Memory>("memories").has("mem_2026-12-25_the-cold-pull"))
  assert.ok(snapshot.cursor("tasks"), "the pull remembered the cursor of the tasks")
  assert.ok(snapshot.cursor("incidents"), "the pull remembered the cursor of the incidents")
  assert.ok(snapshot.cursor("memories"), "the pull remembered the cursor of the memories")
  assert.equal(
    calls.filter((call) => call.db === "tasks")[0]?.since,
    undefined,
    "the cold pull asks for the whole feed",
  )
})

test("the second pull takes only what changed since the cursor", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(task("task:warm:1"))
  await board.putTask(task("task:warm:2"))
  await board.putIncident(incident("inc:warm:1"))
  await store.sync()

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  const cursor = snapshot.cursor("tasks")
  assert.ok(cursor, "the cold pull left a cursor")

  await board.putTask({ ...task("task:warm:2"), title: "the second version" })
  const calls = watchFeed(board)
  await store.sync()

  const taskCalls = calls.filter((call) => call.db === "tasks")
  assert.equal(taskCalls.length, 1)
  assert.equal(taskCalls[0]?.since, cursor, "the pull asked for the changes since the cursor")
  assert.equal(taskCalls[0]?.count, 1, "only the changed document travelled")
  const incidentCalls = calls.filter((call) => call.db === "incidents")
  assert.equal(incidentCalls[0]?.count, 0, "nothing changed in the incidents")

  const changed = snapshot.readDocs<Task>("tasks").get("task:warm:2")
  assert.equal(changed?.value.title, "the second version")
  assert.ok(changed?.rev, "the delta carries the revision of the remote server")
  assert.notEqual(snapshot.cursor("tasks"), undefined)
  assert.notEqual(snapshot.cursor("tasks"), cursor, "the cursor moved on")
})

test("the incremental pull keeps the revision of the remote server and asks for no document twice", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(task("task:rev:1"))
  await store.sync()

  const fetched: string[] = []
  const originalGet = board.getTask.bind(board)
  board.getTask = async (id: string) => {
    fetched.push(id)
    return await originalGet(id)
  }

  await board.putTask({ ...task("task:rev:1"), title: "the second version" })
  await store.sync()
  assert.deepEqual(fetched, [], "the feed carried the revision - no round trip per document")

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  const cached = snapshot.readDocs<Task>("tasks").get("task:rev:1")
  const onBoard = await board.listTasks()
  assert.equal(cached?.rev, onBoard.find((doc) => doc.value.id === "task:rev:1")?.rev)
})

test("a document the remote server deleted leaves the snapshot", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(task("task:gone:1"))
  await board.putTask(task("task:stays:1"))
  await store.sync()

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:gone:1"))

  board.deleteDocument("tasks", "task:gone:1")
  await store.sync()

  assert.equal(
    snapshot.readDocs<Task>("tasks").has("task:gone:1"),
    false,
    "the tombstone removed the document from the snapshot",
  )
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:stays:1"), "the other document stayed")
})

test("a board that does not know the change feed falls back to the full pull", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(withoutChangeFeed(board))
  t.after(() => server.close())
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await board.putTask(task("task:legacy:1"))
  await board.putIncident(incident("inc:legacy:1"))

  const listings: string[] = []
  const originalList = board.listTasks.bind(board)
  board.listTasks = async (filter) => {
    listings.push("tasks")
    return await originalList(filter)
  }

  const report = await store.sync()
  assert.equal(report.pending, 0)

  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:legacy:1"), "the full pull filled the snapshot")
  assert.ok(snapshot.readDocs<Incident>("incidents").has("inc:legacy:1"))
  assert.deepEqual(listings, ["tasks"], "the pull fell back to the full listing")
  assert.equal(snapshot.cursor("tasks"), undefined, "without the feed there is no cursor")
})

test("the snapshot applies the deltas, the tombstones and the cursor in one transaction", async (t) => {
  const cacheDir = scratchDir(t)
  const snapshot = new SnapshotCache(cacheDir)
  snapshot.applyChanges(
    "tasks",
    {
      upserts: new Map([["task:unit:1", { value: task("task:unit:1"), rev: "1-a" }]]),
      deleted: ["task:unit:gone"],
      cursor: "42-abc",
    },
    "2026-12-25T10:00:00.000Z",
  )

  assert.equal(snapshot.readDocs<Task>("tasks").get("task:unit:1")?.rev, "1-a")
  assert.equal(snapshot.cursor("tasks"), "42-abc")
  assert.equal(snapshot.pulledAt("tasks"), "2026-12-25T10:00:00.000Z")

  snapshot.putDoc("tasks", "task:unit:gone", task("task:unit:gone"))
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:unit:gone"))
  snapshot.applyChanges(
    "tasks",
    { upserts: new Map(), deleted: ["task:unit:gone"], cursor: "43-def" },
    "2026-12-25T10:05:00.000Z",
  )
  assert.equal(snapshot.readDocs<Task>("tasks").has("task:unit:gone"), false)
  assert.equal(snapshot.cursor("tasks"), "43-def")
})

test("a snapshot database of an older release keeps its documents and gains the cursor", async (t) => {
  const dir = scratchDir(t)
  const path = join(dir, "snapshot.db")
  // The schema of a snapshot database before the change feed existed.
  const legacy = new DatabaseSync(path)
  legacy.exec(`
    CREATE TABLE snapshot_docs (db TEXT NOT NULL, id TEXT NOT NULL, rev TEXT, payload TEXT NOT NULL, PRIMARY KEY (db, id));
    CREATE TABLE snapshot_meta (db TEXT PRIMARY KEY, pulled_at TEXT NOT NULL);
    CREATE TABLE snapshot_ledger (repo_key TEXT PRIMARY KEY, payload TEXT NOT NULL);
  `)
  legacy
    .prepare("INSERT INTO snapshot_docs (db, id, rev, payload) VALUES (?, ?, ?, ?)")
    .run("tasks", "task:legacy:1", "1-old", JSON.stringify(task("task:legacy:1")))
  legacy
    .prepare("INSERT INTO snapshot_meta (db, pulled_at) VALUES (?, ?)")
    .run("tasks", "2026-12-20T10:00:00.000Z")
  legacy.close()

  const snapshot = new SnapshotCache(dir)
  assert.ok(
    snapshot.readDocs<Task>("tasks").has("task:legacy:1"),
    "the documents of the older release survive the upgrade",
  )
  assert.equal(snapshot.cursor("tasks"), undefined, "the older release had no cursor")

  snapshot.applyChanges(
    "tasks",
    { upserts: new Map(), deleted: [], cursor: "7-x" },
    "2026-12-26T10:00:00.000Z",
  )
  assert.equal(snapshot.cursor("tasks"), "7-x", "the column of the cursor is there")
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:legacy:1"))
})

test("the CouchDB board answers the change feed with the revisions and the tombstones", async (t) => {
  const fixture = await startCouchdbFixture()
  if (!fixture) {
    t.skip("docker is not available - the test brings its own CouchDB")
    return
  }
  const suffix = randomBytes(4).toString("hex")
  const tasksDb = `rattorney_test_feed_tasks_${suffix}`
  const store = new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb: `rattorney_test_feed_req_${suffix}`,
    approvalsDb: `rattorney_test_feed_app_${suffix}`,
    tasksDb,
    incidentsDb: `rattorney_test_feed_incidents_${suffix}`,
    memoriesDb: `rattorney_test_feed_memories_${suffix}`,
    workersDb: `rattorney_test_feed_workers_${suffix}`,
    timeoutMs: 5000,
  })
  t.after(async () => {
    await store.destroyDatabases()
    fixture.stop()
  })
  await store.init()

  await store.putTask(task("task:feed:1"))
  const cold = await store.changesSince("tasks", undefined)
  const first = cold.results.find((entry) => entry.id === "task:feed:1")
  assert.ok(first, "the feed carries the task")
  assert.equal(first.deleted, false)
  assert.ok(first.rev, "the feed carries the revision")
  assert.equal((first.doc as Task | undefined)?.title, "the offline task")
  assert.equal((first.doc as Record<string, unknown> | undefined)?._rev, undefined, "the storage fields are stripped")

  // The change of a document travels with its new revision.
  await store.putTask({ ...task("task:feed:1"), title: "the second version" })
  const warm = await store.changesSince("tasks", cold.cursor)
  const changed = warm.results.find((entry) => entry.id === "task:feed:1")
  assert.ok(changed, "the feed carries the change")
  assert.equal(changed.deleted, false)
  assert.notEqual(changed.rev, first.rev, "the change carries the new revision")
  assert.equal((changed.doc as Task | undefined)?.title, "the second version")

  // A deletion on the remote server travels as a tombstone.
  const rev = (await store.getTask("task:feed:1"))?.rev
  assert.ok(rev)
  const auth = Buffer.from(`${fixture.username}:${fixture.adminPassword}`, "utf8").toString("base64")
  const removed = await fetch(
    `${fixture.url}/${encodeURIComponent(tasksDb)}/${encodeURIComponent("task:feed:1")}?rev=${encodeURIComponent(rev)}`,
    { method: "DELETE", headers: { authorization: `Basic ${auth}` } },
  )
  assert.equal(removed.status, 200)
  const afterDelete = await store.changesSince("tasks", warm.cursor)
  const tombstone = afterDelete.results.find((entry) => entry.id === "task:feed:1")
  assert.ok(tombstone, "the feed carries the tombstone")
  assert.equal(tombstone.deleted, true)
  assert.equal(tombstone.doc, undefined, "a tombstone carries no document")
})
}
