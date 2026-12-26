import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { MemoryStore, WorkEngine } from "../src/index.js"
import {
  type AbilityCatalogData,
  type PublishedFocusState,
  readTaskFocusLock,
  writeTaskFocusLock,
} from "../src/core/task-focus.js"
import { publishCatalog } from "./seed-focus-catalog.js"

const CATALOG: AbilityCatalogData = {
  abilities: [
    "domain:general-development",
    "domain:testing-and-reliability",
    "skill:explore-and-archive",
    "skill:implement-features",
    "skill:test-design-and-boundaries",
    "skill:req-house-style",
    "skill:req-authoring-and-audit",
    "reminder:simplicity-first",
  ],
  focusProfiles: {
    explore: ["skill:explore-and-archive"],
    implement: ["domain:general-development", "skill:implement-features"],
    verify: ["domain:testing-and-reliability", "skill:test-design-and-boundaries"],
    "audit-srq": ["skill:req-house-style", "skill:req-authoring-and-audit"],
  },
}

function makeIsolatedFocusEnv(t: test.TestContext): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-task-focus-close-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const machine = publishCatalog(dir, CATALOG.abilities, CATALOG.focusProfiles)
  return { ...process.env, ...machine, RATTORNEY_CONTRACT_PUBLISH: "off" }
}

function makeEngine(env: NodeJS.ProcessEnv) {
  const store = new MemoryStore()
  const published: Array<{ session: string; focus: PublishedFocusState }> = []
  const work = new WorkEngine(store, undefined, {
    env,
    publishFocus: (session, focus) => {
      published.push({ session, focus })
    },
  })
  return { store, work, published }
}

test("SRQ-RAT-182: closing or releasing an unclaimed taskFocus task preserves caller focus and sends no unload", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const caller = "ses_caller_unclaimed"

  // Caller holds an ad-hoc session focus (no task-focus lock).
  writeFocus(
    caller,
    { requests: ["req:open-1"], abilities: ["domain:general-development"], setAt: 100, toolCalls: 3 },
    env,
  )

  const unclaimedForClose = await work.createTask({
    title: "Outdated audit task",
    project: "rattorney",
    taskFocus: [{ label: "Audit SRQ", profile: "audit-srq" }],
  })
  assert.ok(unclaimedForClose.ok && unclaimedForClose.value)

  const closed = await work.closeTask({
    taskId: unclaimedForClose.value.id,
    resolution: "superseded",
    sessionId: caller,
  })
  assert.ok(closed.ok && closed.value)
  assert.equal(closed.value.status, "superseded")
  assert.deepEqual(readFocus(caller, env), {
    requests: ["req:open-1"],
    abilities: ["domain:general-development"],
    setAt: 100,
    toolCalls: 3,
  })
  assert.equal(readTaskFocusLock(caller, env), undefined)
  assert.deepEqual(published, [])

  // Also preserve caller focus when releasing an unclaimed taskFocus task.
  const unclaimedForRelease = await work.createTask({
    title: "Never claimed task",
    project: "rattorney",
    taskFocus: [{ label: "Explore", profile: "explore" }],
  })
  assert.ok(unclaimedForRelease.ok && unclaimedForRelease.value)

  const released = await work.releaseTask({
    taskId: unclaimedForRelease.value.id,
    sessionId: caller,
  })
  assert.ok(released.ok && released.value)
  assert.deepEqual(readFocus(caller, env)?.abilities, ["domain:general-development"])
  assert.deepEqual(published, [])

  // Also preserve caller focus and lock when caller actively holds another task's focus lock.
  const callersOwnTask = await work.createTask({
    title: "Caller's claimed task",
    project: "rattorney",
    taskFocus: [{ label: "Implement", profile: "implement" }],
  })
  assert.ok(callersOwnTask.ok && callersOwnTask.value)
  await work.claimTask({ taskId: callersOwnTask.value.id, sessionId: caller })
  const publishedBeforeSecondClose = published.length

  const anotherUnclaimed = await work.createTask({
    title: "Another unclaimed audit task",
    project: "rattorney",
    taskFocus: [{ label: "Audit SRQ", profile: "audit-srq" }],
  })
  assert.ok(anotherUnclaimed.ok && anotherUnclaimed.value)

  const closedDeclined = await work.closeTask({
    taskId: anotherUnclaimed.value.id,
    resolution: "declined",
    sessionId: caller,
  })
  assert.ok(closedDeclined.ok && closedDeclined.value)
  assert.deepEqual(readFocus(caller, env)?.abilities, [
    "domain:general-development",
    "skill:implement-features",
  ])
  assert.equal(readTaskFocusLock(caller, env)?.taskId, callersOwnTask.value.id)
  assert.deepEqual(published.slice(publishedBeforeSecondClose), [])
})

test("SRQ-RAT-182: closing or releasing a task claimed by another session preserves caller focus and unloads only the claimant", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const owner = "ses_task_owner"
  const caller = "ses_other_caller"

  // Case 1: force-close while owner holds an active claim and lock.
  const taskForClose = await work.createTask({
    title: "Owner claimed task to close",
    project: "rattorney",
    taskFocus: [{ label: "Explore", profile: "explore" }],
  })
  assert.ok(taskForClose.ok && taskForClose.value)
  await work.claimTask({ taskId: taskForClose.value.id, sessionId: owner })
  assert.deepEqual(readFocus(owner, env)?.abilities, ["skill:explore-and-archive"])
  assert.equal(readTaskFocusLock(owner, env)?.taskId, taskForClose.value.id)

  writeFocus(
    caller,
    { requests: ["req:caller-work"], abilities: ["domain:testing-and-reliability"], setAt: 200, toolCalls: 2 },
    env,
  )
  const publishedBeforeClose = published.length

  const closed = await work.closeTask({
    taskId: taskForClose.value.id,
    resolution: "superseded",
    sessionId: caller,
    force: true,
  })
  assert.ok(closed.ok && closed.value)
  assert.deepEqual(readFocus(caller, env), {
    requests: ["req:caller-work"],
    abilities: ["domain:testing-and-reliability"],
    setAt: 200,
    toolCalls: 2,
  })
  assert.equal(readFocus(owner, env), undefined)
  assert.equal(readTaskFocusLock(owner, env), undefined)
  assert.deepEqual(published.slice(publishedBeforeClose), [
    { session: owner, focus: { abilities: [], unloaded: true } },
  ])

  // Case 2: close after owner's lease expired (no force) while owner still holds the task lock.
  const claimTime = new Date("2026-12-25T10:00:00.000Z")
  const afterExpiry = new Date("2026-12-25T11:00:00.000Z")
  const taskExpired = await work.createTask({
    title: "Owner expired-lease task",
    project: "rattorney",
    taskFocus: [{ label: "Verify", profile: "verify" }],
  })
  assert.ok(taskExpired.ok && taskExpired.value)
  await work.claimTask({ taskId: taskExpired.value.id, sessionId: owner, now: claimTime })
  const publishedBeforeExpiredClose = published.length

  const closedExpired = await work.closeTask({
    taskId: taskExpired.value.id,
    resolution: "superseded",
    sessionId: caller,
    now: afterExpiry,
  })
  assert.ok(closedExpired.ok && closedExpired.value)
  assert.deepEqual(readFocus(caller, env)?.abilities, ["domain:testing-and-reliability"])
  assert.equal(readFocus(owner, env), undefined)
  assert.equal(readTaskFocusLock(owner, env), undefined)
  assert.deepEqual(published.slice(publishedBeforeExpiredClose), [
    { session: owner, focus: { abilities: [], unloaded: true } },
  ])

  // Case 3: force-release by another session unloads owner and preserves caller.
  const taskForRelease = await work.createTask({
    title: "Owner claimed task to release",
    project: "rattorney",
    taskFocus: [{ label: "Explore", profile: "explore" }],
  })
  assert.ok(taskForRelease.ok && taskForRelease.value)
  await work.claimTask({ taskId: taskForRelease.value.id, sessionId: owner })
  const publishedBeforeRelease = published.length

  const released = await work.releaseTask({
    taskId: taskForRelease.value.id,
    sessionId: caller,
    force: true,
  })
  assert.ok(released.ok && released.value)
  assert.deepEqual(readFocus(caller, env)?.abilities, ["domain:testing-and-reliability"])
  assert.equal(readFocus(owner, env), undefined)
  assert.equal(readTaskFocusLock(owner, env), undefined)
  assert.deepEqual(published.slice(publishedBeforeRelease), [
    { session: owner, focus: { abilities: [], unloaded: true } },
  ])
})

test("SRQ-RAT-182: closing a previously released task does not clear the former claimant's new focus", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const formerOwner = "ses_former_owner"
  const caller = "ses_later_closer"
  const tClaim = new Date("2026-12-25T10:00:00.000Z")
  const tRelease = new Date("2026-12-25T10:05:00.000Z")
  const tClose = new Date("2026-12-25T10:10:00.000Z")

  const created = await work.createTask({
    title: "Released then superseded task",
    project: "rattorney",
    taskFocus: [{ label: "Audit SRQ", profile: "audit-srq" }],
  })
  assert.ok(created.ok && created.value)

  await work.claimTask({ taskId: created.value.id, sessionId: formerOwner, now: tClaim })
  await work.releaseTask({ taskId: created.value.id, sessionId: formerOwner, now: tRelease })
  assert.equal(readFocus(formerOwner, env), undefined)
  assert.equal(readTaskFocusLock(formerOwner, env), undefined)

  // Former owner moves on to unrelated ad-hoc focus (no lock).
  writeFocus(
    formerOwner,
    { requests: ["req:new-work"], abilities: ["domain:general-development"], setAt: 300, toolCalls: 1 },
    env,
  )
  writeFocus(
    caller,
    { requests: ["req:caller"], abilities: ["reminder:simplicity-first"], setAt: 301, toolCalls: 0 },
    env,
  )
  const publishedBeforeClose = published.length

  const closed = await work.closeTask({
    taskId: created.value.id,
    resolution: "superseded",
    sessionId: caller,
    now: tClose,
  })
  assert.ok(closed.ok && closed.value)
  assert.deepEqual(readFocus(formerOwner, env)?.abilities, ["domain:general-development"])
  assert.deepEqual(readFocus(caller, env)?.abilities, ["reminder:simplicity-first"])
  assert.deepEqual(published.slice(publishedBeforeClose), [])
})

test("SRQ-RAT-182: closing or releasing Task A after switching to Task B keeps Task B focus and lock", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const session = "ses_switch_then_close"

  const taskA = await work.createTask({
    title: "Task A",
    project: "rattorney",
    taskFocus: [{ label: "Explore A", profile: "explore" }],
  })
  const taskB = await work.createTask({
    title: "Task B",
    project: "rattorney",
    taskFocus: [{ label: "Verify B", profile: "verify" }],
  })
  assert.ok(taskA.ok && taskA.value && taskB.ok && taskB.value)

  await work.claimTask({ taskId: taskA.value.id, sessionId: session })
  await work.claimTask({ taskId: taskB.value.id, sessionId: session })
  const publishedBeforeRelease = published.length

  const releasedA = await work.releaseTask({ taskId: taskA.value.id, sessionId: session })
  assert.ok(releasedA.ok && releasedA.value)
  assert.deepEqual(readFocus(session, env)?.abilities, [
    "domain:testing-and-reliability",
    "skill:test-design-and-boundaries",
  ])
  assert.equal(readTaskFocusLock(session, env)?.taskId, taskB.value.id)
  assert.deepEqual(published.slice(publishedBeforeRelease), [])
})

test("SRQ-RAT-182: idempotent re-close keeps new focus, while a session holding this task's lock still loses it", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const owner = "ses_idempotent_owner"
  const lockHolder = "ses_lock_holder"

  const taskClosed = await work.createTask({
    title: "Closed twice task",
    project: "rattorney",
    taskFocus: [{ label: "Explore", profile: "explore" }],
  })
  assert.ok(taskClosed.ok && taskClosed.value)
  await work.claimTask({ taskId: taskClosed.value.id, sessionId: owner })
  await work.closeTask({ taskId: taskClosed.value.id, resolution: "superseded", sessionId: owner })

  // Owner starts unrelated work; an idempotent re-close must not wipe it.
  writeFocus(
    owner,
    { requests: ["req:after-close"], abilities: ["domain:general-development"], setAt: 400, toolCalls: 0 },
    env,
  )
  const publishedBeforeReclose = published.length
  const reclosed = await work.closeTask({
    taskId: taskClosed.value.id,
    resolution: "superseded",
    sessionId: owner,
  })
  assert.ok(reclosed.ok && reclosed.value)
  assert.deepEqual(readFocus(owner, env)?.abilities, ["domain:general-development"])
  assert.deepEqual(published.slice(publishedBeforeReclose), [])

  // A session that holds the lock of this very task (even without a claim) loses it on close.
  const unclaimedLocked = await work.createTask({
    title: "Task with stray lock",
    project: "rattorney",
    taskFocus: [{ label: "Explore", profile: "explore" }],
  })
  assert.ok(unclaimedLocked.ok && unclaimedLocked.value)
  writeFocus(
    lockHolder,
    { requests: [], abilities: ["skill:explore-and-archive"], setAt: 410, toolCalls: 0 },
    env,
  )
  writeTaskFocusLock(
    lockHolder,
    {
      taskId: unclaimedLocked.value.id,
      stepIndex: 1,
      stepLabel: "Explore",
      requiredAbilities: ["skill:explore-and-archive"],
    },
    env,
  )
  const publishedBeforeLockClose = published.length
  const closedLocked = await work.closeTask({
    taskId: unclaimedLocked.value.id,
    resolution: "superseded",
    sessionId: lockHolder,
  })
  assert.ok(closedLocked.ok && closedLocked.value)
  assert.equal(readFocus(lockHolder, env), undefined)
  assert.equal(readTaskFocusLock(lockHolder, env), undefined)
  assert.deepEqual(published.slice(publishedBeforeLockClose), [
    { session: lockHolder, focus: { abilities: [], unloaded: true } },
  ])
})
