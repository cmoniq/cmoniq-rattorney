import test from "node:test"
import assert from "node:assert/strict"
import { CachedRemoteStore, MemoryStore, RemoteHttpStore, RequestContractEngine } from "../src/index.js"
import {
  REPO,
  SESSION,
  SERVICE_TOKEN,
  incident,
  ledger,
  memory,
  message,
  portOf,
  scratchDir,
  startBoard,
  task,
} from "./offline-fixtures.js"

/**
 * Proves t-c9fc56 (inc:2026-12-18-the-reads-of-the-store-do-not-overlay-the-queued-writes-while-the-board-answers):
 * while pending outbox writes have not yet finished draining after reconnect, online reads overlay
 * pending entries across requests/tasks/incidents/memories while keeping parked conflicts and the
 * fail-closed commit ledger authoritative from the board.
 */
function makeStore(url: string, cacheDir: string, clock: { value: number }): CachedRemoteStore {
  return new CachedRemoteStore({
    remote: new RemoteHttpStore({ url, token: SERVICE_TOKEN, timeoutMs: 2000 }),
    cacheDir,
    checkoutKey: "overlay-test-checkout",
    sessionId: SESSION,
    now: () => new Date(clock.value),
    autoSync: false,
  })
}

test("online request reads overlay pending outbox readings even while remote answers empty", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock)
  const engine = new RequestContractEngine(store)

  // Queue a session prompt + reading while the board is unreachable.
  await server.close()
  await engine.recordPrompt({ session: SESSION, prompt: "add feature while offline" })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [{ "requested-action": "add feature", "expected-result": "feature exists" }],
  })
  assert.equal(reading.ok, true)
  const requestId = reading.raisedIds?.[0]
  assert.ok(requestId)
  const queuedId = reading.record?.id
  assert.ok(queuedId)

  // Board comes back online and still holds nothing for this session (outbox not drained yet).
  const back = await startBoard(board, port)
  t.after(() => back.close())
  clock.value += 60_000
  assert.equal((await store.health()).ok, true)
  assert.deepEqual(await board.listMessagesBySession(SESSION), [])

  // Online reads overlay the pending outbox entry instead of returning empty remote state.
  const bySession = await store.listMessagesBySession(SESSION)
  assert.equal(bySession.length, 1)
  assert.equal(bySession[0]?.id, queuedId)
  assert.equal(bySession[0]?.state, "working")

  const all = await store.listAllMessages({ state: "working" })
  assert.equal(all.length, 1)
  assert.equal(all[0]?.id, queuedId)

  const byReq = await store.findMessageByRequestId(requestId)
  assert.equal(byReq?.id, queuedId)

  const point = await store.getMessage(queuedId)
  assert.equal(point?.value.id, queuedId)
  assert.equal(point?.value.state, "working")

  // A subsequent online validation against the overlaid record succeeds and clears the
  // superseded pending outbox entry without self-conflicting on later sync.
  const validated = await engine.recordValidation({
    session: SESSION,
    requestId,
    verdict: "completed",
    expectedResult: "feature exists",
    evidence: "verified",
  })
  assert.equal(validated.ok, true)
  assert.equal((await store.getMessage(queuedId))?.value.state, "validated")
  assert.equal((await board.getMessage(queuedId))?.value.state, "validated")
  assert.equal(store.outbox.list({ dbs: ["requests"] }).length, 0)
  const report = await store.sync({ repoKeys: [] })
  assert.equal(report.parked, 0)
})

test("online reads overlay pending work items, respect filters, skip parked conflicts, and keep ledger fail-closed", async (t) => {
  const cacheDir = scratchDir(t)
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeStore(server.url, cacheDir, clock)

  // Seed one open task and one message on the board before the outage.
  await board.putTask(task("task:overlay:existing"))
  await board.putMessage(message("msg:parked:1", "board v1"))
  const existingTaskRev = (await store.getTask("task:overlay:existing"))?.rev
  const parkedMsgRev = (await store.getMessage("msg:parked:1"))?.rev
  assert.ok(existingTaskRev && parkedMsgRev)

  await server.close()
  // Offline: close existing task, create new task/incident/memory, queue approval ledger, and edit msg:parked:1.
  await store.putTaskIfMatch({ ...task("task:overlay:existing"), status: "resolved" }, existingTaskRev)
  await store.putTask(task("task:overlay:new"))
  await store.putIncident(incident("inc:overlay:new"))
  await store.putMemory(memory("mem_2026-12-22_overlay"))
  await store.recordApprovedCommit(ledger("sha-overlay-pending"))
  await store.putMessageIfMatch(message("msg:parked:1", "client divergent edit"), parkedMsgRev)

  // Another session advances msg:parked:1 on the board.
  await board.putMessageIfMatch(message("msg:parked:1", "board v2"), parkedMsgRev)

  // Board returns online (outbox not drained yet).
  const back = await startBoard(board, port)
  t.after(() => back.close())
  clock.value += 60_000
  assert.equal((await store.health()).ok, true)

  // Pending task/incident/memory writes overlay online reads, and resolved task drops from status=open filter.
  const openTasks = await store.listTasks({ status: "open" })
  assert.deepEqual(
    openTasks.map((doc) => doc.value.id),
    ["task:overlay:new"],
  )
  assert.equal((await store.getTask("task:overlay:existing"))?.value.status, "resolved")
  assert.equal((await store.getTask("task:overlay:new"))?.value.id, "task:overlay:new")
  assert.equal((await store.listIncidents()).some((d) => d.value.id === "inc:overlay:new"), true)
  assert.equal((await store.getIncident("inc:overlay:new"))?.value.id, "inc:overlay:new")
  assert.equal((await store.listMemories()).some((d) => d.value.id === "mem_2026-12-22_overlay"), true)
  assert.equal((await store.getMemory("mem_2026-12-22_overlay"))?.value.id, "mem_2026-12-22_overlay")

  // Commit approval ledger stays strictly fail-closed until synced to the board (SRQ-RAT-132).
  assert.equal(await store.isCommitApproved(REPO, "sha-overlay-pending"), false)

  // After sync parks msg:parked:1, parked entries never hide the board's version on online reads.
  const synced = await store.sync({ repoKeys: [REPO] })
  assert.equal(synced.parked, 1)
  assert.equal((await store.getMessage("msg:parked:1"))?.value.prompt, "board v2")
  assert.equal((await store.listAllMessages({})).find((m) => m.id === "msg:parked:1")?.prompt, "board v2")
  assert.equal(await store.isCommitApproved(REPO, "sha-overlay-pending"), true)
})
