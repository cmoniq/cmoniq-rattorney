import assert from "node:assert/strict"
import test from "node:test"
import type { Event, Tool } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool, MemoryStore, RequestContractEngine, type Task, WorkEngine } from "../src/index.js"
import { AT, MINUTE } from "./work-helpers.js"

/** Proves TST-RAT-011 and TST-RAT-215: how long a renewed lease lasts, and that the lease follows the work of the session. */

const TASK = "task:lease-renewal"

interface Bench {
  readonly store: MemoryStore
  readonly work: WorkEngine
  readonly tool: Tool
  /** Move the clock to so many minutes after the start. */
  readonly goTo: (minute: number) => void
  readonly task: () => Promise<Task>
  /** The minutes that remain on the lease at the current time. */
  readonly remaining: () => Promise<number>
  /** How often the claims of a session were looked up. */
  readonly lookups: () => number
}

async function makeBench(t: test.TestContext, onFailOpen?: (where: string) => void): Promise<Bench> {
  t.mock.timers.enable({ apis: ["Date"], now: AT })
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  let lookups = 0
  const list = store.listTasks.bind(store)
  store.listTasks = async (filter) => {
    if (filter?.claimSession) lookups += 1
    return await list(filter)
  }
  const tool = createSessionContractTool({
    engine: new RequestContractEngine(store, work),
    store,
    resolveCheckout: async () => ({ dir: "/nowhere", repoRoot: "/nowhere" }),
    onFailOpen: (where) => onFailOpen?.(where),
  })
  await work.createTask({ id: TASK, title: "Lease", project: "p" })
  const task = async (): Promise<Task> => (await store.getTask(TASK))!.value
  return {
    store,
    work,
    tool,
    goTo: (minute) => t.mock.timers.setTime(AT.getTime() + minute * MINUTE),
    task,
    remaining: async () => (Date.parse((await task()).claim!.leaseExpiresAt) - Date.now()) / MINUTE,
    lookups: () => lookups,
  }
}

function readCall(sessionId: string): Event {
  return { kind: "tool.before", ide: "claude-code", sessionId, cwd: "/nowhere", tool: "Read", path: "/nowhere/a.md", input: {} }
}

test("repeated renewals keep the length of the lease instead of adding up (SRQ-RAT-011)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  for (const minute of [20, 40, 60, 80, 100, 120]) {
    bench.goTo(minute)
    assert.equal((await bench.work.renewLease({ taskId: TASK, sessionId: "s1" })).ok, true)
    assert.equal(await bench.remaining(), 30, `minute ${minute}`)
  }
})

test("a renewal keeps the length that the claim or the latest renewal named (SRQ-RAT-011)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1", leaseMs: 60 * MINUTE })
  bench.goTo(50)
  await bench.work.renewLease({ taskId: TASK, sessionId: "s1" })
  assert.equal(await bench.remaining(), 60)
  await bench.work.renewLease({ taskId: TASK, sessionId: "s1", leaseMs: 90 * MINUTE })
  bench.goTo(130)
  await bench.work.renewLease({ taskId: TASK, sessionId: "s1" })
  assert.equal(await bench.remaining(), 90)
  // Another session that names no number gets the default, not the length of the former claim.
  await bench.work.releaseTask({ taskId: TASK, sessionId: "s1" })
  await bench.work.claimTask({ taskId: TASK, sessionId: "s2" })
  bench.goTo(150)
  await bench.work.renewLease({ taskId: TASK, sessionId: "s2" })
  assert.equal(await bench.remaining(), 30)
})

test("a claim recorded without a lease length renews with the default length (SRQ-RAT-011)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  const stored = (await bench.store.getTask(TASK))!
  // The shape that every claim had before the length was recorded, after two hours of renewals.
  const { sessionId, claimedAt, attempt } = stored.value.claim!
  const claim = { sessionId, claimedAt, attempt, leaseExpiresAt: new Date(AT.getTime() + 130 * MINUTE).toISOString() }
  await bench.store.putTaskIfMatch({ ...stored.value, claim }, stored.rev)
  bench.goTo(120)
  assert.equal((await bench.work.renewLease({ taskId: TASK, sessionId: "s1" })).ok, true)
  assert.equal(await bench.remaining(), 30)
})

const ACTIONS: readonly (readonly [string, Event])[] = [
  ["prompt", { kind: "prompt", ide: "claude-code", sessionId: "s1", cwd: "/nowhere", prompt: "go on", origin: "user", marks: [], ideDetails: {}, sources: {} }],
  ["tool call", readCall("s1")],
]
for (const [name, event] of ACTIONS) {
  test(`a ${name} renews the lease once less than half of the lease remains (SRQ-RAT-215)`, async (t) => {
    const bench = await makeBench(t)
    await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
    bench.goTo(15)
    await bench.tool.handle(event)
    assert.equal(await bench.remaining(), 15, "exactly half is left: no renewal")
    bench.goTo(16)
    await bench.tool.handle(event)
    assert.equal(await bench.remaining(), 30)
    assert.equal((await bench.task()).claim?.attempt, 1)
    assert.equal((await bench.task()).claim?.claimedAt, AT.toISOString())
  })
}

test("work keeps the claim for hours, with few lookups (SRQ-RAT-215)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  for (let minute = 0; minute <= 180; minute += 1) {
    bench.goTo(minute)
    for (let call = 0; call < 5; call += 1) await bench.tool.handle(readCall("s1"))
    assert.ok((await bench.remaining()) >= 15, `minute ${minute}`)
  }
  assert.ok(bench.lookups() <= 60, `${bench.lookups()} lookups for 905 tool calls`)
})

test("a claim made after an idle lookup is renewed in time (SRQ-RAT-215)", async (t) => {
  const bench = await makeBench(t)
  await bench.tool.handle(readCall("s1"))
  // Another process claims the task with a short lease; the session reports the call afterwards.
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1", leaseMs: 4 * MINUTE })
  await bench.tool.handle({
    kind: "tool.after", ide: "claude-code", sessionId: "s1", cwd: "/nowhere", tool: "Bash",
    command: `rattorney task claim ${TASK} --lease-min 4`, input: { command: `rattorney task claim ${TASK} --lease-min 4` },
    result: "claimed",
  })
  bench.goTo(3)
  await bench.tool.handle(readCall("s1"))
  assert.equal(await bench.remaining(), 4)
})

test("an expired lease returns with the next action, unless another session claimed the task (SRQ-RAT-215)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  bench.goTo(100)
  await bench.tool.handle(readCall("s1"))
  assert.equal(await bench.remaining(), 30)
  assert.equal((await bench.task()).claim?.attempt, 1)

  bench.goTo(200)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s2" })
  await bench.tool.handle(readCall("s1"))
  assert.equal((await bench.task()).claim?.sessionId, "s2")
  assert.equal((await bench.task()).claim?.attempt, 2)
})

test("the action of another session and a task that is not ongoing renew nothing (SRQ-RAT-215)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  bench.goTo(20)
  await bench.tool.handle(readCall("s2"))
  assert.equal(await bench.remaining(), 10)

  await bench.work.releaseTask({ taskId: TASK, sessionId: "s1" })
  const released = await bench.task()
  assert.equal(released.status, "open")
  await bench.tool.handle(readCall("s1"))
  assert.deepEqual(await bench.task(), released)

  await bench.work.releaseTask({ taskId: TASK, status: "blocked", handoff: { to: "human", summary: "decide" } })
  const blocked = await bench.task()
  bench.goTo(40)
  await bench.tool.handle(readCall("s1"))
  assert.deepEqual(await bench.task(), blocked)
})

test("a store that does not answer never stops the call, and the renewal is tried again (SRQ-RAT-215)", async (t) => {
  const failures: string[] = []
  const bench = await makeBench(t, (where) => failures.push(where))
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  const list = bench.store.listTasks
  bench.store.listTasks = async () => { throw new Error("board is down") }
  bench.goTo(20)
  assert.deepEqual(await bench.tool.handle(readCall("s1")), [])
  assert.ok(failures.includes("lease-renewal"))
  bench.store.listTasks = list
  bench.goTo(22)
  await bench.tool.handle(readCall("s1"))
  assert.equal(await bench.remaining(), 30)
})

test("an outage of the remote server queues no renewal, and the lease returns after it (SRQ-RAT-215)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  const before = await bench.task()
  Object.assign(bench.store, { degraded: true })
  bench.goTo(20)
  await bench.tool.handle(readCall("s1"))
  assert.deepEqual(await bench.task(), before)
  Object.assign(bench.store, { degraded: false })
  bench.goTo(40)
  await bench.tool.handle(readCall("s1"))
  assert.equal(await bench.remaining(), 30)
})

test("claiming the own task again keeps the lease length (SRQ-RAT-011)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1", leaseMs: 60 * MINUTE })
  bench.goTo(10)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  assert.equal(await bench.remaining(), 60)
})

test("the end of a long tool call renews the lease as well (SRQ-RAT-215)", async (t) => {
  const bench = await makeBench(t)
  await bench.work.claimTask({ taskId: TASK, sessionId: "s1" })
  await bench.tool.handle(readCall("s1"))
  bench.goTo(25)
  await bench.tool.handle({
    kind: "tool.after", ide: "claude-code", sessionId: "s1", cwd: "/nowhere", tool: "Bash",
    command: "npm test", input: { command: "npm test" }, result: "ok",
  })
  assert.equal(await bench.remaining(), 30)
})
