import test from "node:test"
import assert from "node:assert/strict"
import { CachedRemoteStore, MemoryStore, RemoteHttpStore } from "../src/index.js"
import { tryAcquireSyncLock } from "../src/store/offline/sync-lock.js"
import {
  SESSION,
  SERVICE_TOKEN,
  incident,
  memory,
  portOf,
  scratchDir,
  startBoard,
  task,
} from "./offline-fixtures.js"

/**
 * Proves TST-RAT-129, TST-RAT-130 — shared workstation outbox across processes, automatic
 * reconnect drain, sync locking, replay-only without bulk pulls, and failure cooldown.
 */

function makeStore(
  url: string,
  cacheDir: string,
  clock: { value: number },
  autoSync = true,
): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    sessionId: SESSION,
    now: () => new Date(clock.value),
    autoSync,
  })
}

test("2B: shared work-item databases share one workstation outbox across worktrees", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  const store1 = makeStore(server.url, cacheDir, clock, false)
  const store2 = makeStore(server.url, cacheDir, clock, false)
  await server.close()

  await store1.putTask(task("task:shared:1"))
  await store1.putIncident(incident("inc:shared:1"))
  await store1.putMemory(memory("mem_2026-12-04_shared"))

  // Second process/worktree immediately sees the offline task, incident, and memory.
  const tasks = await store2.listTasks()
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0]?.value.id, "task:shared:1")
  assert.equal((await store2.listIncidents()).length, 1)
  assert.equal((await store2.listMemories()).length, 1)

  // Updating the same task in place keeps one outbox file (no duplicate/self-conflict).
  await store2.putTask({ ...task("task:shared:1"), status: "resolved", title: "resolved by wt2" })

  const updated = await store1.getTask("task:shared:1")
  assert.equal(updated?.value.status, "resolved")
  const health = await store1.health()
  assert.equal(health.offline?.pendingWrites, 3)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await store2.sync()
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 3)
  assert.equal((await board.getTask("task:shared:1"))?.value.status, "resolved")
})

test("auto-sync drains pending outboxes automatically once the board answers again", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock, true)

  await server.close()
  await store.putTask(task("task:auto:1"))
  await store.putIncident(incident("inc:auto:1"))
  assert.equal((await store.health()).offline?.pendingWrites, 2)

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  await store.listTasks()
  await store.tryAutoSync()

  assert.ok(await board.getTask("task:auto:1"), "queued task auto-synced to board")
  assert.ok(await board.getIncident("inc:auto:1"), "queued incident auto-synced to board")
  assert.equal((await store.health()).offline?.pendingWrites, 0)
})

test("sync lock prevents concurrent auto-sync from double-replaying while another sync holds it", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock, false)

  await server.close()
  await store.putTask(task("task:locked:1"))

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  const release = tryAcquireSyncLock(store.layout.snapshotDir, () => new Date(clock.value))
  assert.ok(release, "lock acquired")

  const skipped = await store.tryAutoSync()
  assert.equal(skipped, undefined)
  assert.equal(await board.getTask("task:locked:1"), undefined)

  release()
  const synced = await store.tryAutoSync()
  assert.equal(synced?.pending, 0)
  assert.ok(await board.getTask("task:locked:1"))
})

test("auto-sync replays pending writes without bulk multi-db pull and backs off after failures", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  let activeServer: Awaited<ReturnType<typeof startBoard>> | undefined = await startBoard(board)
  t.after(async () => {
    if (activeServer) await activeServer.close()
  })
  const port = portOf(activeServer.url)
  const url = activeServer.url
  const clock = { value: Date.now() }
  const store = makeStore(url, cacheDir, clock, true)

  await activeServer.close()
  activeServer = undefined
  await store.putTask(task("task:replay-only:1"))

  const bulkCalls: string[] = []
  board.listTasks = async () => {
    bulkCalls.push("listTasks")
    throw new Error("bulk listTasks must not run during auto-sync")
  }

  activeServer = await startBoard(board, port)
  clock.value += 60_000

  const report = await store.tryAutoSync()
  assert.equal(report?.pending, 0)
  assert.deepEqual(bulkCalls, [], "tryAutoSync must replay pending writes without bulk snapshot pull")
  assert.ok(await board.getTask("task:replay-only:1"), "queued task still drained to board")

  // Queue another task, then make putTaskIfMatch fail once to verify failure cooldown.
  await activeServer.close()
  activeServer = undefined
  await store.putTask(task("task:cooldown:1"))
  let pushAttempts = 0
  let onSecondPush: (() => void) | undefined
  const secondPushDone = new Promise<void>((resolve) => {
    onSecondPush = resolve
  })
  const origPutTaskIfMatch = board.putTaskIfMatch.bind(board)
  board.putTaskIfMatch = async (doc, rev) => {
    pushAttempts += 1
    if (pushAttempts === 1) throw new Error("transient write timeout")
    const res = await origPutTaskIfMatch(doc, rev)
    onSecondPush?.()
    return res
  }
  activeServer = await startBoard(board, port)
  clock.value += 60_000

  const failed = await store.tryAutoSync()
  assert.equal(failed?.pending, 1)
  assert.equal(pushAttempts, 1)

  const peer = makeStore(url, cacheDir, clock, false)
  clock.value += 5_000
  assert.equal((await peer.health()).ok, true)

  assert.equal((await store.health()).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(pushAttempts, 1, "onBoardAnswered respects cooldown after a failed auto-sync")

  clock.value += 31_000
  assert.equal((await store.health()).ok, true)
  await secondPushDone
  await store.tryAutoSync()
  assert.equal(pushAttempts, 2)
  assert.ok(await board.getTask("task:cooldown:1"))
})
