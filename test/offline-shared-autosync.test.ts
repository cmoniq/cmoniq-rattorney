import test from "node:test"
import assert from "node:assert/strict"
import { realpathSync, rmSync } from "node:fs"
import { gitCommonDir } from "../src/hooks/git.js"
import {
  CachedRemoteStore,
  MemoryStore,
  RemoteHttpStore,
  runInCheckout,
} from "../src/index.js"
import { tryAcquireSyncLock } from "../src/store/offline/sync-lock.js"
import {
  SESSION,
  SERVICE_TOKEN,
  git,
  incident,
  ledger,
  memory,
  message,
  portOf,
  scratchDir,
  scratchRepo,
  startBoard,
  task,
} from "./offline-fixtures.js"

/** Create a linked git worktree beside a scratch primary repository.
 * Proves TST-RAT-129, TST-RAT-130 — the system requirements whose proof this suite carries.
 */
function addWorktree(t: { after: (fn: () => void) => void }, primary: string, branch: string): string {
  const wt = `${primary}-${branch}`
  git(primary, ["worktree", "add", "-b", branch, wt])
  t.after(() => rmSync(wt, { recursive: true, force: true }))
  return realpathSync(wt)
}

/** Build an unpinned CachedRemoteStore with controllable clock and auto-sync flag. */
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

test("2B: all five offline databases share a workstation outbox across worktrees", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const wt1 = addWorktree(t, primary, "wt-1")
  const wt2 = addWorktree(t, primary, "wt-2")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }

  const store1 = makeStore(server.url, cacheDir, clock, false)
  const store2 = makeStore(server.url, cacheDir, clock, false)
  await server.close()

  // Session 1 in wt1 creates work items and a session request record while offline.
  await runInCheckout(wt1, async () => {
    await store1.putTask(task("task:shared:1"))
    await store1.putIncident(incident("inc:shared:1"))
    await store1.putMemory(memory("mem_2026-12-04_shared"))
    await store1.putMessage(message("msg:wt1:private", "shared across worktrees"))
  })

  // Session 2 in wt2 immediately sees wt1's offline task, incident, memory, and request record.
  await runInCheckout(wt2, async () => {
    const tasks = await store2.listTasks()
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]?.value.id, "task:shared:1")
    assert.equal((await store2.listIncidents()).length, 1)
    assert.equal((await store2.listMemories()).length, 1)
    assert.equal((await store2.listAllMessages({})).length, 1)

    // Session 2 updates the same task in place (one outbox file, no duplicate/self-conflict).
    await store2.putTask({ ...task("task:shared:1"), status: "resolved", title: "resolved by wt2" })
  })

  // Session 1 sees Session 2's update immediately, and health counts each shared entry once.
  const updated = await runInCheckout(wt1, () => store1.getTask("task:shared:1"))
  assert.equal(updated?.value.status, "resolved")
  const health = await runInCheckout(wt1, () => store1.health())
  assert.equal(health.offline?.pendingWrites, 4)

  // Board returns: sync writes task:shared:1 once with wt2's closed state, plus wt1's request.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  const report = await runInCheckout(wt2, () => store2.sync({ repoKeys: [] }))
  assert.equal(report.pending, 0)
  assert.equal(report.parked, 0)
  assert.equal(report.outcomes.length, 4)
  assert.equal((await board.getTask("task:shared:1"))?.value.status, "resolved")
  assert.ok(await board.getMessage("msg:wt1:private"))
})

test("auto-sync drains pending outboxes automatically once the board answers again", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock, true)
  const repoKey = gitCommonDir(primary)

  await server.close()
  await runInCheckout(primary, async () => {
    await store.putTask(task("task:auto:1"))
    await store.recordApprovedCommit({
      ...ledger("sha-auto-1", "tree-auto-1"),
      repo: repoKey,
      id: `commit:${repoKey}:sha-auto-1`,
    })
  })
  assert.equal((await store.health()).offline?.pendingWrites, 2)

  // Board comes back and the 30s latch expires; a normal read triggers background auto-sync.
  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  await runInCheckout(primary, () => store.listTasks())
  // Await the in-flight auto-sync (or verify it already finished).
  await store.tryAutoSync()

  assert.ok(await board.getTask("task:auto:1"), "queued task auto-synced to board")
  assert.equal(await board.isCommitApproved(repoKey, "sha-auto-1"), true, "queued ledger auto-synced")
  assert.equal((await store.health()).offline?.pendingWrites, 0)
})

test("sync lock prevents concurrent auto-sync from double-replaying while another sync holds it", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock, false)

  await server.close()
  await runInCheckout(primary, () => store.putTask(task("task:locked:1")))

  const server2 = await startBoard(board, port)
  t.after(() => server2.close())
  clock.value += 60_000

  const release = tryAcquireSyncLock(store.layout.snapshotDir, () => new Date(clock.value))
  assert.ok(release, "lock acquired")

  // While locked by another process, tryAutoSync skips cleanly without throwing.
  const skipped = await store.tryAutoSync()
  assert.equal(skipped, undefined)
  assert.equal(await board.getTask("task:locked:1"), undefined)

  // Once released, tryAutoSync replays the queued task cleanly.
  release()
  const synced = await store.tryAutoSync()
  assert.equal(synced?.pending, 0)
  assert.ok(await board.getTask("task:locked:1"))
})

test("auto-sync replays pending writes without bulk multi-db pull and backs off after failures", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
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
  await runInCheckout(primary, () => store.putTask(task("task:replay-only:1")))

  // Board comes back, but bulk listTasks/listAllMessages fail (simulating a slow/large board).
  const bulkCalls: string[] = []
  board.listAllMessages = async () => {
    bulkCalls.push("listAllMessages")
    throw new Error("bulk listAllMessages must not run during auto-sync")
  }
  board.listTasks = async () => {
    bulkCalls.push("listTasks")
    throw new Error("bulk listTasks must not run during auto-sync")
  }

  activeServer = await startBoard(board, port)
  clock.value += 60_000

  const report = await runInCheckout(primary, () => store.tryAutoSync())
  assert.equal(report?.pending, 0)
  assert.deepEqual(bulkCalls, [], "tryAutoSync must replay pending writes without bulk snapshot pull")
  assert.ok(await board.getTask("task:replay-only:1"), "queued task still drained to board")

  // Queue another task, then make putTaskIfMatch fail once to verify failure cooldown.
  await activeServer.close()
  activeServer = undefined
  await runInCheckout(primary, () => store.putTask(task("task:cooldown:1")))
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

  // First tryAutoSync hits the transient failure, leaves pending=1, and starts the 30s cooldown.
  const failed = await runInCheckout(primary, () => store.tryAutoSync())
  assert.equal(failed?.pending, 1)
  assert.equal(pushAttempts, 1)

  // Another client clears the shared outage marker so this client talks to the board again 5s later.
  const peer = makeStore(url, cacheDir, clock, false)
  clock.value += 5_000
  assert.equal((await peer.health()).ok, true)

  // Board call succeeds, but onBoardAnswered respects cooldown and does not spin-loop auto-sync.
  assert.equal((await runInCheckout(primary, () => store.health())).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(pushAttempts, 1, "onBoardAnswered respects cooldown after a failed auto-sync")

  // Once the 30s cooldown elapses, the next board call triggers background auto-sync and drains cleanly.
  clock.value += 31_000
  assert.equal((await runInCheckout(primary, () => store.health())).ok, true)
  await secondPushDone
  await store.tryAutoSync()
  assert.equal(pushAttempts, 2)
  assert.ok(await board.getTask("task:cooldown:1"))
})
