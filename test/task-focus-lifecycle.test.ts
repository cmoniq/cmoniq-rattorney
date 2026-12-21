import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { MemoryStore, WorkEngine } from "../src/index.js"
import {
  readTaskFocusLock,
  type AbilityCatalogData,
  type PublishedFocusState,
} from "../src/core/task-focus.js"
import { runLockedFocusWork } from "../src/adapters/mcp-focus-work.js"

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
  const dir = mkdtempSync(join(tmpdir(), "rattorney-task-focus-life-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "abilities.json"), `${JSON.stringify(CATALOG, null, 2)}\n`, "utf8")
  return { ...process.env, CMONIQ_WORK_FOCUS_STATE_DIR: dir, RATTORNEY_CONTRACT_PUBLISH: "off" }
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

test("SRQ-RAT-182: full multi-step lifecycle (claim, focus_work lock, strict order, conclude/skip, unload, close)", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const session = "ses_lifecycle"

  // Seed unrelated prior session focus to verify claim unloads it.
  writeFocus(
    session,
    { requests: ["req:old"], abilities: ["skill:req-house-style"], setAt: 1, toolCalls: 9 },
    env,
  )

  const created = await work.createTask({
    title: "Three-step task",
    project: "rattorney",
    taskFocus: [
      { label: "Explore", profile: "explore" },
      { label: "Implement", profile: "implement" },
      { label: "Verify", profile: "verify" },
    ],
  })
  assert.ok(created.ok && created.value)
  const taskId = created.value.id

  // 1. Claim activates Step 1, unloads prior focus, locks lower bound, publishes to rizzstructions.
  const claimed = await work.claimTask({ taskId, sessionId: session })
  assert.ok(claimed.ok && claimed.value)
  assert.equal(claimed.value.taskFocus?.[0].status, "active")
  assert.equal(claimed.value.taskFocus?.[1].status, "pending")
  assert.equal(claimed.value.taskFocus?.[2].status, "pending")
  assert.deepEqual(readFocus(session, env)?.abilities, ["skill:explore-and-archive"])
  assert.equal(readFocus(session, env)?.toolCalls, 0)
  assert.deepEqual(readTaskFocusLock(session, env)?.requiredAbilities, ["skill:explore-and-archive"])
  assert.deepEqual(published.at(-1), {
    session,
    focus: { abilities: ["skill:explore-and-archive"] },
  })

  // 2. focus_work allows adding abilities on top of active step, refuses dropping mandatory abilities.
  const added = runLockedFocusWork(
    { abilities: ["skill:explore-and-archive", "reminder:simplicity-first"] },
    { session, env },
  )
  assert.equal(added.ok, true)
  assert.deepEqual(readFocus(session, env)?.abilities, [
    "skill:explore-and-archive",
    "reminder:simplicity-first",
  ])

  const dropped = runLockedFocusWork({ abilities: ["reminder:simplicity-first"] }, { session, env })
  assert.equal(dropped.ok, false)
  assert.match(dropped.text, /skill:explore-and-archive/)
  assert.match(dropped.text, /#1/)
  assert.deepEqual(readFocus(session, env)?.abilities, [
    "skill:explore-and-archive",
    "reminder:simplicity-first",
  ])

  // 3. Strict step order & non-empty evidence / skip reason.
  const outOfOrder = await work.updateFocusStep({
    taskId,
    step: 2,
    action: "conclude",
    evidence: "tried to jump ahead",
    sessionId: session,
  })
  assert.equal(outOfOrder.ok, false)
  assert.match(outOfOrder.detail ?? "", /Strict focus step order/i)

  const emptyEvidence = await work.updateFocusStep({
    taskId,
    action: "conclude",
    evidence: "   ",
    sessionId: session,
  })
  assert.equal(emptyEvidence.ok, false)
  assert.match(emptyEvidence.detail ?? "", /non-empty evidence/i)

  const emptyReason = await work.updateFocusStep({
    taskId,
    action: "skip",
    reason: "",
    sessionId: session,
  })
  assert.equal(emptyReason.ok, false)
  assert.match(emptyReason.detail ?? "", /non-empty skip reason/i)

  // 4. close_task(completed) refused while steps remain unfinished.
  const prematureClose = await work.closeTask({ taskId, resolution: "completed", sessionId: session })
  assert.equal(prematureClose.ok, false)
  assert.equal(prematureClose.reason, "focus-incomplete")
  assert.match(prematureClose.detail ?? "", /#1 Explore \(active\)/)
  assert.match(prematureClose.detail ?? "", /#2 Implement \(pending\)/)

  // 5. Conclude Step 1 -> drops Step 1 + ad-hoc ability, activates Step 2 with Step 2 lower bound.
  const step1Done = await work.updateFocusStep({
    taskId,
    step: 1,
    action: "conclude",
    evidence: "Read all relevant modules.",
    sessionId: session,
  })
  assert.ok(step1Done.ok && step1Done.value)
  assert.equal(step1Done.value.taskFocus?.[0].status, "completed")
  assert.equal(step1Done.value.taskFocus?.[0].evidence, "Read all relevant modules.")
  assert.equal(step1Done.value.taskFocus?.[1].status, "active")
  assert.deepEqual(readFocus(session, env)?.abilities, [
    "domain:general-development",
    "skill:implement-features",
  ])
  assert.deepEqual(readTaskFocusLock(session, env)?.requiredAbilities, [
    "domain:general-development",
    "skill:implement-features",
  ])
  assert.deepEqual(published.at(-1), {
    session,
    focus: { abilities: ["domain:general-development", "skill:implement-features"] },
  })

  // 6. Skip Step 2 -> records skipReason, activates Step 3.
  const step2Skipped = await work.updateFocusStep({
    taskId,
    action: "skip",
    reason: "No code changes required.",
    sessionId: session,
  })
  assert.ok(step2Skipped.ok && step2Skipped.value)
  assert.equal(step2Skipped.value.taskFocus?.[1].status, "skipped")
  assert.equal(step2Skipped.value.taskFocus?.[1].skipReason, "No code changes required.")
  assert.equal(step2Skipped.value.taskFocus?.[2].status, "active")
  assert.deepEqual(readFocus(session, env)?.abilities, [
    "domain:testing-and-reliability",
    "skill:test-design-and-boundaries",
  ])

  // 7. Conclude final Step 3 -> removes lock, marks session focus missing, publishes unloaded state.
  const step3Done = await work.updateFocusStep({
    taskId,
    step: 3,
    action: "conclude",
    evidence: "All tests pass.",
    sessionId: session,
  })
  assert.ok(step3Done.ok && step3Done.value)
  assert.equal(step3Done.value.taskFocus?.[2].status, "completed")
  assert.equal(readTaskFocusLock(session, env), undefined)
  assert.equal(readFocus(session, env), undefined)
  assert.deepEqual(published.at(-1), {
    session,
    focus: { abilities: [], unloaded: true },
  })

  // 8. Close completed succeeds once all steps finished and publishes unloaded state.
  const closed = await work.closeTask({ taskId, resolution: "completed", sessionId: session })
  assert.ok(closed.ok && closed.value)
  assert.equal(closed.value.status, "resolved")
  assert.equal(readTaskFocusLock(session, env), undefined)
  assert.equal(readFocus(session, env), undefined)
  assert.deepEqual(published.at(-1), {
    session,
    focus: { abilities: [], unloaded: true },
  })
})

test("SRQ-RAT-182: release unloads focus and re-claim resumes at first unfinished step", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const sessionA = "ses_worker_a"
  const sessionB = "ses_worker_b"

  const created = await work.createTask({
    title: "Resumable task",
    project: "rattorney",
    taskFocus: [
      { label: "Explore", profile: "explore" },
      { label: "Implement", profile: "implement" },
    ],
  })
  assert.ok(created.ok && created.value)
  const taskId = created.value.id

  await work.claimTask({ taskId, sessionId: sessionA })
  await work.updateFocusStep({ taskId, action: "conclude", evidence: "Explored.", sessionId: sessionA })
  assert.deepEqual(readFocus(sessionA, env)?.abilities, [
    "domain:general-development",
    "skill:implement-features",
  ])

  const released = await work.releaseTask({ taskId, sessionId: sessionA })
  assert.ok(released.ok && released.value)
  assert.equal(readTaskFocusLock(sessionA, env), undefined)
  assert.equal(readFocus(sessionA, env), undefined)
  assert.deepEqual(published.at(-1), {
    session: sessionA,
    focus: { abilities: [], unloaded: true },
  })
  assert.equal(released.value.taskFocus?.[0].status, "completed")
  assert.equal(released.value.taskFocus?.[1].status, "pending")

  const reclaimed = await work.claimTask({ taskId, sessionId: sessionB })
  assert.ok(reclaimed.ok && reclaimed.value)
  assert.equal(reclaimed.value.taskFocus?.[0].status, "completed")
  assert.equal(reclaimed.value.taskFocus?.[1].status, "active")
  assert.deepEqual(readFocus(sessionB, env)?.abilities, [
    "domain:general-development",
    "skill:implement-features",
  ])
  assert.equal(readTaskFocusLock(sessionB, env)?.stepIndex, 2)

  // Conclude Step 2, release before close, then re-claim: focus stays missing (no step reactivated).
  await work.updateFocusStep({ taskId, action: "conclude", evidence: "Implemented.", sessionId: sessionB })
  await work.releaseTask({ taskId, sessionId: sessionB })
  const reclaimedDone = await work.claimTask({ taskId, sessionId: sessionA })
  assert.ok(reclaimedDone.ok && reclaimedDone.value)
  assert.equal(reclaimedDone.value.taskFocus?.[0].status, "completed")
  assert.equal(reclaimedDone.value.taskFocus?.[1].status, "completed")
  assert.equal(readFocus(sessionA, env), undefined)
  assert.equal(readTaskFocusLock(sessionA, env), undefined)
})

test("SRQ-RAT-182: close declined/superseded bypasses incomplete-steps gate and unloads focus", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work, published } = makeEngine(env)
  const session = "ses_decline"

  for (const resolution of ["declined", "superseded"] as const) {
    const created = await work.createTask({
      title: `Task to ${resolution}`,
      project: "rattorney",
      taskFocus: [{ label: "Explore", profile: "explore" }],
    })
    assert.ok(created.ok && created.value)
    await work.claimTask({ taskId: created.value.id, sessionId: session })
    assert.ok(readFocus(session, env))
    assert.ok(readTaskFocusLock(session, env))

    const closed = await work.closeTask({
      taskId: created.value.id,
      resolution,
      sessionId: session,
    })
    assert.ok(closed.ok && closed.value)
    assert.equal(readFocus(session, env), undefined)
    assert.equal(readTaskFocusLock(session, env), undefined)
    assert.deepEqual(published.at(-1), {
      session,
      focus: { abilities: [], unloaded: true },
    })
  }
})

test("SRQ-RAT-182: claiming Task B replaces Task A focus and lock while leaving Task A untouched", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work } = makeEngine(env)
  const session = "ses_switch"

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
  assert.deepEqual(readFocus(session, env)?.abilities, ["skill:explore-and-archive"])
  assert.equal(readTaskFocusLock(session, env)?.taskId, taskA.value.id)

  await work.claimTask({ taskId: taskB.value.id, sessionId: session })
  assert.deepEqual(readFocus(session, env)?.abilities, [
    "domain:testing-and-reliability",
    "skill:test-design-and-boundaries",
  ])
  assert.equal(readTaskFocusLock(session, env)?.taskId, taskB.value.id)

  const reloadedA = await work.getTask(taskA.value.id)
  assert.equal(reloadedA?.taskFocus?.[0].status, "active")
})
