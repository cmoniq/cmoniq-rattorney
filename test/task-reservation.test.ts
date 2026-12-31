/** Proves TST-RAT-220 and TST-RAT-221: a free task is reserved when a session opens it, and the answer asks for the claim. */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { MemoryStore, readTaskHistory, SplitStore, type Store, WorkEngine } from "../src/index.js"
import { listReadyTaskRecords } from "../src/core/task-ready.js"
import { openTask } from "../src/core/task-reservation.js"
import { callTool } from "./mcp-tool-caller.js"
import { makeClient, scratchDir, startBoard, task as boardTask } from "./offline-fixtures.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { MINUTE, racingStore, storeWithTaskWrites } from "./work-helpers.js"

const ID = "task:2026-12-30-free"
const OPENED_AT = Date.parse("2026-12-30T12:00:00.000Z")
const END = "2026-12-30T12:05:00.000Z"
const RESERVED_FOR_A = { sessionId: "ses_a", reservedAt: "2026-12-30T12:00:00.000Z", expiresAt: END }

/** One open task, and a clock that stands at the moment a session opens it. */
async function freeTask(t: TestContext): Promise<{ store: MemoryStore; work: WorkEngine }> {
  t.mock.timers.enable({ apis: ["Date"], now: OPENED_AT - MINUTE })
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({ id: ID, title: "A free task", project: "demo" })
  assert.ok(created.ok, created.detail)
  t.mock.timers.setTime(OPENED_AT)
  return { store, work }
}

const open = async (store: Store, session?: string) =>
  parseMarkedJson((await callTool(store, "get_task", { id: ID, ...(session ? { session } : {}) })).text)
const claim = (store: Store, session: string) => callTool(store, "claim_task", { id: ID, session })
const stored = async (store: Store) => (await store.getTask(ID))!

test("opening a free task reserves it for the session for 5 minutes and changes nothing else", async (t) => {
  const { store } = await freeTask(t)
  const before = (await stored(store)).value

  const opened = await open(store, "ses_a")

  assert.deepEqual(opened.reservation, RESERVED_FOR_A)
  assert.deepEqual((await stored(store)).value, { ...before, reservation: RESERVED_FOR_A })
  assert.equal((await readTaskHistory(store, ID))?.versions.length, 0)
})

test("until its end a reservation refuses the claim of another session, however often the task is opened", async (t) => {
  const { store } = await freeTask(t)
  await open(store, "ses_a")

  t.mock.timers.setTime(OPENED_AT + 2 * MINUTE)
  assert.deepEqual((await open(store, "ses_a")).reservation, RESERVED_FOR_A)
  assert.deepEqual((await open(store, "ses_b")).reservation, RESERVED_FOR_A)

  t.mock.timers.setTime(Date.parse(END) - 1)
  const refused = await claim(store, "ses_b")
  assert.ok(refused.refused)
  assert.ok(refused.text.includes(`reserved for session ses_a until ${END}`), refused.text)
  assert.equal((await stored(store)).value.status, "open")

  t.mock.timers.setTime(Date.parse(END))
  const accepted = await claim(store, "ses_b")
  assert.ok(!accepted.refused, accepted.text)
  assert.equal((await stored(store)).value.claim?.sessionId, "ses_b")
})

test("the reserving session can claim at once, and the claim takes the place of the reservation", async (t) => {
  const { store } = await freeTask(t)
  await open(store, "ses_a")

  const accepted = await claim(store, "ses_a")

  assert.ok(!accepted.refused, accepted.text)
  const { value } = await stored(store)
  assert.equal(value.claim?.sessionId, "ses_a")
  assert.equal(value.reservation, undefined)
})

test("a reservation that has ended is not shown, and the next session gets one of its own", async (t) => {
  const { store } = await freeTask(t)
  await open(store, "ses_a")
  t.mock.timers.setTime(Date.parse(END))

  assert.equal((await open(store)).reservation, undefined)
  assert.deepEqual((await open(store, "ses_b")).reservation, {
    sessionId: "ses_b",
    reservedAt: END,
    expiresAt: "2026-12-30T12:10:00.000Z",
  })
})

test("only an open task that nobody has claimed is reserved and gets the hint", async (t) => {
  const held: Record<string, (work: WorkEngine) => Promise<{ ok: boolean; detail?: string }>> = {
    "in the backlog": (work) => work.updateTask(ID, { status: "backlog" }),
    blocked: (work) => work.updateTask(ID, { status: "blocked" }),
    "claimed by another session": (work) => work.claimTask({ taskId: ID, sessionId: "ses_b" }),
    "claimed by the session itself": (work) => work.claimTask({ taskId: ID, sessionId: "ses_a" }),
    closed: (work) => work.closeTask({ taskId: ID, resolution: "dropped" }),
    "handed to a person": (work) => work.updateTask(ID, { handoff: { to: "human", summary: "Decide the wording" } }),
    "due later": (work) => work.updateTask(ID, { handoff: { to: "agent", summary: "Go on in February", after: "2027-02-01" } }),
    "behind an unfinished task": async (work) => {
      await work.createTask({ id: "task:2026-12-30-first", title: "First", project: "demo" })
      return work.updateTask(ID, { blockedBy: ["task:2026-12-30-first"] })
    },
  }
  for (const [name, hold] of Object.entries(held)) {
    await t.test(name, async (t) => {
      const { store, work } = await freeTask(t)
      const change = await hold(work)
      assert.ok(change.ok, change.detail)
      const { rev } = await stored(store)

      const opened = await open(store, "ses_a")

      assert.equal(opened.id, ID)
      assert.equal(opened.reservation, undefined)
      assert.equal(opened.claimHint, undefined)
      assert.equal((await stored(store)).rev, rev)
    })
  }
})

test("a reserved task is offered to its reserving session, omitted for rivals and anonymous callers, and other tasks stay ready", async (t) => {
  const { store, work } = await freeTask(t)
  await work.createTask({ id: "task:2026-12-30-second", title: "Another free task", project: "demo" })
  const ready = async (sessionId?: string) =>
    (await listReadyTaskRecords(store, { project: "demo", ...(sessionId ? { sessionId } : {}) })).map((task) => task.id)

  await open(store, "ses_a")
  assert.deepEqual((await ready("ses_a")).sort(), [ID, "task:2026-12-30-second"])
  assert.deepEqual(await ready("ses_b"), ["task:2026-12-30-second"])
  assert.deepEqual(await ready(), ["task:2026-12-30-second"])

  t.mock.timers.setTime(Date.parse(END))
  assert.deepEqual((await ready()).sort(), [ID, "task:2026-12-30-second"])
  assert.deepEqual((await ready("ses_b")).sort(), [ID, "task:2026-12-30-second"])
})

test("of two sessions that open the task at the same moment, the slower one is told about the reservation", async (t) => {
  const { store } = await freeTask(t)
  const racing = racingStore(store, async () => {
    await openTask(store, ID, "ses_b")
  })

  const opened = await openTask(racing, ID, "ses_a")

  assert.equal(opened?.task.reservation?.sessionId, "ses_b")
  assert.ok(opened?.claimHint?.includes(`reserved for session ses_b until ${END}`), opened?.claimHint)
})

test("a session that loses the race against a claim sees the claim and no hint", async (t) => {
  const { store, work } = await freeTask(t)
  const racing = racingStore(store, async () => {
    await work.claimTask({ taskId: ID, sessionId: "ses_b" })
  })

  const opened = await openTask(racing, ID, "ses_a")

  assert.equal(opened?.task.claim?.sessionId, "ses_b")
  assert.equal(opened?.claimHint, undefined)
})

test("a reservation that cannot be saved leaves the task readable and says so", async (t) => {
  await t.test("the store fails", async (t) => {
    const { store } = await freeTask(t)
    const opened = await open(storeWithTaskWrites(store, () => Promise.reject(new Error("no space left"))), "ses_a")
    assert.equal(opened.title, "A free task")
    assert.equal(opened.reservation, undefined)
    assert.match(opened.claimHint, /It is not reserved, because the store did not save the reservation\./)
  })

  await t.test("every write loses its race", async (t) => {
    const { store } = await freeTask(t)
    let writes = 0
    const restless = storeWithTaskWrites(store, async (task, rev) => {
      writes += 1
      await store.putTask({ ...(await stored(store)).value, title: `Title ${writes}` })
      return store.putTaskIfMatch(task, rev)
    })
    const opened = await open(restless, "ses_a")
    assert.equal(opened.reservation, undefined)
    assert.match(opened.claimHint, /It is not reserved, because other sessions keep changing the task\./)
    assert.ok(writes < 10, `gave up after ${writes} writes`)
  })

  await t.test("the call names no session", async (t) => {
    const { store } = await freeTask(t)
    const { rev } = await stored(store)
    assert.match((await open(store)).claimHint, /It is not reserved, because the call names no session\./)
    assert.equal((await stored(store)).rev, rev)
  })
})

for (const [name, through] of Object.entries({
  "the cached store": (client: Store) => client,
  "the split store": (client: Store) => new SplitStore({ local: new MemoryStore(), shared: client }),
})) test(`through ${name} a reservation reaches the remote server at once, or not at all when the remote server is offline`, async (t) => {
  const board = new MemoryStore()
  await board.putTask(boardTask("task:offline:1"))
  await board.putTask(boardTask("task:offline:2"))
  const server = await startBoard(board)
  const client = makeClient(server.url, scratchDir(t), { value: Date.now() })
  try {
    const online = await openTask(through(client), "task:offline:1", "ses_a")
    assert.equal(online?.task.reservation?.sessionId, "ses_a")
    assert.equal((await board.getTask("task:offline:1"))?.value.reservation?.sessionId, "ses_a")
    await client.getTask("task:offline:2")
  } finally {
    await server.close()
  }

  const offline = await openTask(through(client), "task:offline:2", "ses_a")

  assert.equal(offline?.task.id, "task:offline:2")
  assert.equal(offline?.task.reservation, undefined)
  assert.match(offline?.claimHint ?? "", /It is not reserved, because the store is offline\./)
  assert.equal((await client.health()).offline?.pendingWrites, 0)
})

test("the command line reserves only for a session that it names", async (t) => {
  const { store } = await freeTask(t)
  const { rev } = await stored(store)

  const nameless = await runCliCapture(["task", "show", ID], store)
  assert.equal(nameless.code, 0, nameless.err)
  assert.match(parseMarkedJson(nameless.out).claimHint, /because the call names no session/)
  assert.equal((await stored(store)).rev, rev)

  const named = await runCliCapture(["task", "show", ID, "--session", "ses_a"], store)
  assert.deepEqual(parseMarkedJson(named.out).reservation, RESERVED_FOR_A)

  const markdown = await runCliCapture(["task", "show", ID, "--session", "ses_a", "--md"], store)
  assert.ok(markdown.out.includes(`reserved for session ses_a until ${END}`), markdown.out)
})

test("a comparison with an earlier version reserves the task too", async (t) => {
  const { store } = await freeTask(t)
  const answer = await callTool(store, "get_task", { id: ID, session: "ses_a", diff: true, since: "2026-12-30T11:00:00.000Z" })
  assert.ok(answer.text.includes(`reserved for session ses_a until ${END}`), answer.text)
  assert.deepEqual((await stored(store)).value.reservation, RESERVED_FOR_A)
})

test("opening or updating a free task states that the claim comes first (SRQ-RAT-221)", async (t) => {
  const claimFirst = /^No session has claimed this task\..*Before you work on it, claim it with claim_task \(CLI: rattorney task claim task:2026-12-30-free\)\.$/
  const reserved = `It is reserved for session ses_a until ${END}`
  const { store } = await freeTask(t)

  const byTool = parseMarkedJson((await callTool(store, "update_task", { id: ID, session: "ses_b", body: "More detail" })).text)
  assert.match(byTool.claimHint, claimFirst)
  assert.doesNotMatch(byTool.claimHint, /reserved/, "an update alone reserves nothing")

  const opened = await open(store, "ses_a")
  assert.match(opened.claimHint, claimFirst)
  assert.ok(opened.claimHint.includes(reserved), opened.claimHint)

  const byCommand = await runCliCapture(["task", "update", ID, "--title", "A better title", "--session", "ses_b"], store)
  assert.equal(byCommand.code, 0, byCommand.err)
  const updated = parseMarkedJson(byCommand.out)
  assert.match(updated.claimHint, claimFirst)
  assert.ok(updated.claimHint.includes(reserved), updated.claimHint)
  assert.deepEqual((await stored(store)).value.reservation, RESERVED_FOR_A, "an update keeps the reservation")

  await claim(store, "ses_a")
  const claimed = parseMarkedJson((await callTool(store, "update_task", { id: ID, session: "ses_a", body: "Done" })).text)
  assert.equal(claimed.claimHint, undefined)
  const claimedByCommand = await runCliCapture(["task", "update", ID, "--title", "The last title", "--session", "ses_a"], store)
  assert.equal(parseMarkedJson(claimedByCommand.out).claimHint, undefined)
})
