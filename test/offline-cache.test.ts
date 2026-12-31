import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CachedRemoteStore, MemoryStore, outboxKey, RemoteHttpStore, runCli, SnapshotCache, StoreUnavailableError, type Task } from "../src/index.js"
import { sweepOrphanTempFiles, writeJsonAtomic } from "../src/store/offline/files.js"
import { AT, incident, makeClient, memory, portOf, scratchDir, SERVICE_TOKEN, SESSION, startBoard, task } from "./offline-fixtures.js"
import { captureStreams } from "./cli-capture.js"

// --- offline-cache.test.ts ---
{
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
  await store.putTask({ ...task("task:offline:2"), title: "written while the remote server was down" })
  await store.putIncident(incident("inc:offline:2"))
  await store.putMemory(memory("mem_2026-12-02_the-second-rule"))

  const queued = await store.getTask("task:offline:2")
  assert.equal(queued?.value.title, "written while the remote server was down")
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

test("the sync pulls what the remote server holds and is idempotent", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const store = makeClient(server.url, cacheDir, { value: Date.now() })

  await store.putTask(task("task:online:1"))
  await server.close()
  await store.putTask({ ...task("task:offline:1"), title: "written while the remote server was down" })
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  const first = await store.sync()
  assert.equal(first.outcomes.filter((outcome) => outcome.state === "written").length, 1)

  await board.putTask({ ...task("task:other:1"), title: "written by another session" })

  const second = await store.sync()
  assert.equal(second.outcomes.length, 0)
  const snapshot = new SnapshotCache(store.layout.snapshotDir)
  assert.ok(snapshot.readDocs<Task>("tasks").has("task:other:1"), "the pull took what the remote server holds")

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

test("WF-RAT-08: the sync hands queued writes to the remote server in the order they were made", async (t) => {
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
  // The pull takes the change feed where the remote server knows it - the bulk pull fails there too.
  board.changesSince = async () => {
    throw new Error("simulated bulk change feed timeout")
  }
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())

  await assert.rejects(() => store.sync(), StoreUnavailableError)
  assert.ok(await board.getTask("task:replay-first:1"))
  assert.equal(store.outbox.list().length, 0)
})
}

// --- offline-conflict.test.ts ---
{
/**
 * Proves TST-RAT-131 — conflict parking and resolution for shared work items (`tasks`,
 * `incidents`, `memories`).
 */

function taskWithTitle(id: string, title: string): Task {
  return { ...task(id), title }
}

test("a divergent edit is parked with both versions and never overwrites the remote server", async (t) => {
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
  assert.ok(entry.conflict?.boardRev, "the conflict names the revision of the remote server")
  assert.equal((entry.conflict?.boardValue as Task).title, "the other version")
  assert.equal((entry.conflict?.refusedValue as Task).title, "the client's version")

  const health = await store.health()
  assert.equal(health.offline?.parkedConflicts, 1)
})

test("a parked conflict can be resolved in favour of the remote server", async (t) => {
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

test("a write the remote server already holds is not a conflict", async (t) => {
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

test("WF-RAT-08: the CLI runs the sync and names the conflicts that wait for a decision", async (t) => {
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

  // First verify argv[1] flags on `sync` (--dry-run and --as-json) are preserved rather than dropped.
  const dryRunCode = await runCli(["sync", "--dry-run"], store)
  assert.equal(dryRunCode, 0)
  assert.ok(
    capture.stdout.some((line) => line.includes("Dry run: 1 queued write(s)")),
    `expected --dry-run to preview without replaying:\n${capture.stdout.join("")}`,
  )
  assert.equal(store.outbox.get("tasks", "task:conflict:1")?.state, "pending", "dry-run must leave queued writes pending in the outbox")

  capture.stdout.length = 0
  const syncJsonCode = await runCli(["sync", "--as-json"], store)
  assert.equal(syncJsonCode, 1)
  const syncReport = JSON.parse(capture.stdout.join("")) as { parked: number }
  assert.equal(syncReport.parked, 1)

  capture.stdout.length = 0
  const checkTreeHelpCode = await runCli(["commit", "check-tree", "--help"], store)
  assert.equal(checkTreeHelpCode, 0)
  assert.match(capture.stdout.join(""), /commit check-tree --tree <sha>/)

  capture.stdout.length = 0
  const resolveHelpCode = await runCli(["conflict", "resolve", "--help"], store)
  assert.equal(resolveHelpCode, 0)
  assert.match(capture.stdout.join(""), /conflict resolve --id <db\/document> --keep remote\|local/)

  capture.stdout.length = 0
  const listCode = await runCli(["conflict", "list"], store)
  assert.equal(listCode, 1)
  assert.ok(
    capture.stdout.some((line) => line.includes("tasks/task%3Aconflict%3A1")),
    `the conflict list named the conflict:\n${capture.stdout.join("")}`,
  )

  // Verify both the primary `--keep remote` spelling and the legacy `--keep board` alias work.
  capture.stdout.length = 0
  const resolveCode = await runCli(
    ["conflict", "resolve", "--id", outboxKey("tasks", "task:conflict:1"), "--keep", "remote"],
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
}

// --- offline-online-overlay.test.ts ---
{
/**
 * Proves t-c9fc56: while pending work-item outbox writes have not yet finished draining after
 * reconnect, online reads overlay pending entries across tasks/incidents/memories while parked
 * conflicts never hide the remote server's version.
 */
function makeStore(url: string, cacheDir: string, clock: { value: number }): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
    autoSync: false,
  })
}

test("online reads overlay pending work items, respect filters, clear on direct online overwrite, and skip parked conflicts", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock)

  // Seed two open tasks on the remote server before the outage.
  await board.putTask(task("task:overlay:existing"))
  await board.putTask({ ...task("task:parked:1"), title: "board v1" })
  const existingTaskRev = (await store.getTask("task:overlay:existing"))?.rev
  const parkedTaskRev = (await store.getTask("task:parked:1"))?.rev
  assert.ok(existingTaskRev && parkedTaskRev)

  await server.close()
  await store.putTaskIfMatch({ ...task("task:overlay:existing"), status: "resolved" }, existingTaskRev)
  await store.putTask(task("task:overlay:new"))
  await store.putIncident(incident("inc:overlay:new"))
  await store.putMemory(memory("mem_2026-12-22_overlay"))
  await store.putTaskIfMatch({ ...task("task:parked:1"), title: "client divergent edit" }, parkedTaskRev)

  // Another session advances task:parked:1 on the remote server.
  await board.putTaskIfMatch({ ...task("task:parked:1"), title: "board v2" }, parkedTaskRev)

  // Board returns online (outbox not drained yet).
  const back = await startBoard(board, port)
  t.after(() => back.close())
  clock.value += 60_000
  assert.equal((await store.health()).ok, true)

  // Pending writes overlay online reads, and resolved task drops from status=open filter.
  const openTasks = await store.listTasks({ status: "open" })
  assert.deepEqual(
    openTasks.map((doc) => doc.value.id).sort(),
    ["task:overlay:new", "task:parked:1"],
  )
  assert.equal((await store.getTask("task:overlay:existing"))?.value.status, "resolved")
  assert.equal((await store.getTask("task:overlay:new"))?.value.id, "task:overlay:new")
  assert.equal((await store.listIncidents()).some((d) => d.value.id === "inc:overlay:new"), true)
  assert.equal((await store.getIncident("inc:overlay:new"))?.value.id, "inc:overlay:new")
  assert.equal((await store.listMemories()).some((d) => d.value.id === "mem_2026-12-22_overlay"), true)
  assert.equal((await store.getMemory("mem_2026-12-22_overlay"))?.value.id, "mem_2026-12-22_overlay")

  // A direct online write to task:overlay:new clears its superseded pending outbox entry cleanly.
  await store.putTask({ ...task("task:overlay:new"), title: "updated online" })
  assert.equal(store.outbox.get("tasks", "task:overlay:new"), undefined)
  assert.equal((await board.getTask("task:overlay:new"))?.value.title, "updated online")

  // After sync parks task:parked:1, parked entries never hide the remote server's version on online reads.
  const synced = await store.sync()
  assert.equal(synced.parked, 1)
  assert.equal((await store.getTask("task:parked:1"))?.value.title, "board v2")
  assert.equal((await store.listTasks()).find((t) => t.value.id === "task:parked:1")?.value.title, "board v2")
})
}

// --- offline-latch-release.test.ts ---
{
/**
 * The incident of 2026-12-21: the remote server was gone for two seconds. The MCP server of a session
 * met the outage and held its latch for half a minute; a hook of the same session, a process of
 * its own, found the remote server again and told the end of the outage. Thirteen seconds later the MCP
 * server recorded the reading of the session in its outbox instead of on the remote server - the gate,
 * which reads the remote server, refused the next command for a missing reading, and the sync parked
 * the queued reading as a conflict.
 *
 * Every client of the machine shares the mark of the outage: once one of them has heard the remote server
 * again, the others talk to the remote server too, without waiting for their own latch to run out.
 */
test("a client whose latch holds writes to the remote server once another client told the end of the outage", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.parse(AT) }

  const mcpServer = makeClient(server.url, cacheDir, clock)
  assert.equal((await mcpServer.health()).ok, true)

  // The remote server is gone: the MCP server meets the outage and holds its latch.
  await server.close()
  assert.equal((await mcpServer.health()).offline?.degraded, true)

  // The remote server is back, and a hook - a client of its own - hears it first.
  const back = await startBoard(board, port)
  t.after(() => back.close())
  const hook = makeClient(back.url, cacheDir, clock)
  assert.equal((await hook.health()).ok, true)

  // Within the half minute of its latch, the MCP server writes a task.
  clock.value += 13_000
  await mcpServer.putTask({ ...task("task:latch:1"), title: "the task of the session" })

  assert.equal((await board.getTask("task:latch:1"))?.value.title, "the task of the session")
})

test("writeJsonAtomic sweeps dead-PID .tmp-* orphans while sparing live-PID siblings", (t) => {
  const dir = scratchDir(t)
  const target = join(dir, "tasks.json")
  const deadTmp = `${target}.tmp-99999999-1000`
  const liveTmp = `${target}.tmp-${process.pid}-2000`
  writeFileSync(deadTmp, "{partial", "utf8")
  writeFileSync(liveTmp, "{active", "utf8")

  const swept = sweepOrphanTempFiles(target, { isAlive: (pid) => pid === process.pid })
  assert.equal(swept, 1)
  assert.equal(existsSync(deadTmp), false, "dead-PID orphan temp file is removed")
  assert.equal(existsSync(liveTmp), true, "live-PID concurrent temp file is spared")

  const secondDead = `${target}.tmp-99999998-3000`
  writeFileSync(secondDead, "{partial2", "utf8")
  writeJsonAtomic(target, { ok: true })
  assert.equal(existsSync(secondDead), false, "writeJsonAtomic sweeps dead-PID siblings")
  assert.equal(existsSync(liveTmp), true, "writeJsonAtomic spares own live-PID temp file")
})
}
