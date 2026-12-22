import test from "node:test"
import assert from "node:assert/strict"
import { CachedRemoteStore, MemoryStore, RemoteHttpStore } from "../src/index.js"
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
 * Proves t-c9fc56: while pending work-item outbox writes have not yet finished draining after
 * reconnect, online reads overlay pending entries across tasks/incidents/memories while parked
 * conflicts never hide the board's version.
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

  // Seed two open tasks on the board before the outage.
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

  // Another session advances task:parked:1 on the board.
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

  // After sync parks task:parked:1, parked entries never hide the board's version on online reads.
  const synced = await store.sync()
  assert.equal(synced.parked, 1)
  assert.equal((await store.getTask("task:parked:1"))?.value.title, "board v2")
  assert.equal((await store.listTasks()).find((t) => t.value.id === "task:parked:1")?.value.title, "board v2")
})
