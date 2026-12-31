import assert from "node:assert/strict"
import test from "node:test"
import { MemoryStore, type Task, WorkEngine } from "../src/index.js"
import { AT } from "./work-helpers.js"

/** Proves TST-RAT-010 for landed tasks: finished work that only waits for its close is not offered again. */

const TASK = "task:landed"
const DELIVERY = { next: "close", branch: "session/s1", worktree: "/w/s1", landedSha: "a".repeat(40) } as const

async function isReadyWith(change: Partial<Task>): Promise<boolean> {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  await work.createTask({ id: TASK, title: "Landed", project: "p", now: AT })
  const stored = (await store.getTask(TASK))!
  await store.putTaskIfMatch({ ...stored.value, ...change }, stored.rev)
  return (await work.listReadyTasks({ project: "p", now: AT, ignoreRoomPlan: true })).some((task) => task.id === TASK)
}

const passed = { check: "tests pass", status: "passed" } as const
const skipped = { check: "screenshots", status: "skipped" } as const

test("a landed task whose checks are all passed or skipped is not ready (SRQ-RAT-010)", async () => {
  assert.equal(await isReadyWith({ delivery: DELIVERY, verification: [passed] }), false)
  assert.equal(await isReadyWith({ delivery: DELIVERY, verification: [passed, skipped] }), false)
  assert.equal(await isReadyWith({ status: "ongoing", delivery: DELIVERY, verification: [passed] }), false)
})

test("a landed task with work left stays ready (SRQ-RAT-010)", async () => {
  for (const status of ["pending", "failed"] as const) {
    assert.equal(await isReadyWith({ delivery: DELIVERY, verification: [passed, { check: "live check", status }] }), true, status)
  }
  assert.equal(await isReadyWith({ delivery: DELIVERY, verification: [] }), true, "no checks")
})

test("passed checks alone, another delivery step, or a batch mark keep the task ready (SRQ-RAT-010)", async () => {
  assert.equal(await isReadyWith({ verification: [passed] }), true, "no delivery")
  for (const next of ["implement", "verify", "land", "activate"] as const) {
    assert.equal(await isReadyWith({ delivery: { ...DELIVERY, next }, verification: [passed] }), true, next)
  }
  assert.equal(await isReadyWith({ delivery: DELIVERY, verification: [passed], batch: { model: "m", roomEstimate: 0.1 } }), true, "batch")
})
