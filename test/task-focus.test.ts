import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleRattorneyMcpRequest, MemoryStore, RequestContractEngine, WorkEngine } from "../src/index.js"
import { type AbilityCatalogData, type PublishedFocusState, readTaskFocusLock } from "../src/core/task-focus.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"
import { readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { runLockedFocusWork } from "../src/adapters/mcp-focus-work.js"

// --- task-focus.test.ts ---
{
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
  const dir = mkdtempSync(join(tmpdir(), "rattorney-task-focus-"))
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

// --- SRQ-RAT-181: Authoring, validation, and creation gate -------------------

test("SRQ-RAT-181: creates and updates tasks with profile, inline abilities, and combined steps", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work } = makeEngine(env)

  const created = await work.createTask({
    title: "Multi-step focus task",
    project: "rattorney",
    taskFocus: [
      { label: "Explore", profile: "explore" },
      { label: "Implement", profile: "implement", abilities: ["reminder:simplicity-first", "skill:implement-features"] },
      { label: "Verify", abilities: ["domain:testing-and-reliability"] },
    ],
  })
  assert.ok(created.ok && created.value, created.detail)
  const steps = created.value.taskFocus ?? []
  assert.equal(steps.length, 3)
  assert.deepEqual(steps[0].resolvedAbilities, ["skill:explore-and-archive"])
  assert.equal(steps[0].status, "pending")
  assert.deepEqual(steps[1].resolvedAbilities, [
    "domain:general-development",
    "skill:implement-features",
    "reminder:simplicity-first",
  ])
  assert.deepEqual(steps[2].resolvedAbilities, ["domain:testing-and-reliability"])

  const updated = await work.updateTask(created.value.id, {
    taskFocus: [{ label: "Single audit step", profile: "audit-srq" }],
  })
  assert.ok(updated.ok && updated.value, updated.detail)
  assert.equal(updated.value.taskFocus?.length, 1)
  assert.deepEqual(updated.value.taskFocus?.[0].resolvedAbilities, [
    "skill:req-house-style",
    "skill:req-authoring-and-audit",
  ])
})

test("SRQ-RAT-181: refuses empty sequence, missing label, empty step, unknown profile, unknown ability, and missing catalog", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work } = makeEngine(env)

  const emptySeq = await work.createTask({ title: "Empty", project: "rattorney", taskFocus: [] })
  assert.equal(emptySeq.ok, false)
  assert.match(emptySeq.detail ?? "", /at least one focus step/i)

  const noLabel = await work.createTask({
    title: "No label",
    project: "rattorney",
    taskFocus: [{ label: "   ", profile: "explore" }],
  })
  assert.equal(noLabel.ok, false)
  assert.match(noLabel.detail ?? "", /missing a non-empty label/i)

  const emptyStep = await work.createTask({
    title: "Empty step",
    project: "rattorney",
    taskFocus: [{ label: "Nothing" }],
  })
  assert.equal(emptyStep.ok, false)
  assert.match(emptyStep.detail ?? "", /needs a focus profile, at least one ability, or both/i)

  const unknownProfile = await work.createTask({
    title: "Unknown profile",
    project: "rattorney",
    taskFocus: [{ label: "Bad profile", profile: "nonexistent-profile" }],
  })
  assert.equal(unknownProfile.ok, false)
  assert.match(unknownProfile.detail ?? "", /unknown focus profile "nonexistent-profile"/i)
  assert.match(unknownProfile.detail ?? "", /audit-srq/)
  assert.match(unknownProfile.detail ?? "", /explore/)

  const unknownAbility = await work.createTask({
    title: "Unknown ability",
    project: "rattorney",
    taskFocus: [{ label: "Bad ability", abilities: ["skill:made-up-skill"] }],
  })
  assert.equal(unknownAbility.ok, false)
  assert.match(unknownAbility.detail ?? "", /unknown abilities: skill:made-up-skill/i)
  assert.match(unknownAbility.detail ?? "", /domain:general-development/)

  const store = new MemoryStore()
  const noCatalogWork = new WorkEngine(store, undefined, { env, readCatalog: () => undefined })
  const missingCatalog = await noCatalogWork.createTask({
    title: "No catalog",
    project: "rattorney",
    taskFocus: [{ label: "Explore", profile: "explore" }],
  })
  assert.equal(missingCatalog.ok, false)
  assert.match(missingCatalog.detail ?? "", /ability catalog/i)
})

test("SRQ-RAT-181: requires taskFocus on batch and audit-plans tasks, optional on ordinary tasks", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const { work } = makeEngine(env)

  const ordinary = await work.createTask({ title: "Ordinary task", project: "rattorney" })
  assert.ok(ordinary.ok && ordinary.value)
  assert.equal(ordinary.value.taskFocus, undefined)

  const batchNoFocus = await work.createTask({
    title: "Batch without focus",
    project: "rattorney",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.1 },
  })
  assert.equal(batchNoFocus.ok, false)
  assert.match(batchNoFocus.detail ?? "", /taskFocus/i)

  const auditNoFocus = await work.createTask({
    title: "Audit plan without focus",
    project: "rattorney",
    chain: "audit-plans",
  })
  assert.equal(auditNoFocus.ok, false)
  assert.match(auditNoFocus.detail ?? "", /taskFocus/i)

  const auditWithFocus = await work.createTask({
    title: "Audit plan with focus",
    project: "rattorney",
    chain: "audit-plans",
    taskFocus: [{ label: "Audit SRQ", profile: "audit-srq" }],
  })
  assert.ok(auditWithFocus.ok && auditWithFocus.value)
})

// --- MCP, CLI, and OpenCode parity -------------------------------------------

test("SRQ-RAT-181/182: MCP tools enforce taskFocus, focus_work lock, focusStep, and close gate", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const prevDir = process.env.CMONIQ_WORK_FOCUS_STATE_DIR
  process.env.CMONIQ_WORK_FOCUS_STATE_DIR = env.CMONIQ_WORK_FOCUS_STATE_DIR
  t.after(() => {
    if (prevDir === undefined) delete process.env.CMONIQ_WORK_FOCUS_STATE_DIR
    else process.env.CMONIQ_WORK_FOCUS_STATE_DIR = prevDir
  })

  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_focus",
    warn: () => {},
  }
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )
    assert.ok(res)
    const result = res.result as { content?: Array<{ type: string; text?: string }> }
    return result.content?.[0]?.text ?? ""
  }

  const created = parseMarkedJson(
    await call("create_task", {
      title: "MCP focus task",
      project: "rattorney",
      taskFocus: [
        { label: "Explore", profile: "explore" },
        { label: "Verify", profile: "verify" },
      ],
    }),
  ) as { id: string }

  await call("claim_task", { id: created.id })
  const refusedDrop = await call("focus_work", { abilities: ["reminder:simplicity-first"] })
  assert.match(refusedDrop, /REFUSED: focus_work cannot drop mandatory abilities/i)

  const allowedAdd = await call("focus_work", {
    abilities: ["skill:explore-and-archive", "reminder:simplicity-first"],
  })
  assert.match(allowedAdd, /The focus of the session is now/i)

  const concluded1 = await call("update_task", {
    id: created.id,
    focusStep: { step: 1, action: "conclude", evidence: "Explored via MCP." },
  })
  assert.match(concluded1, /"activeStep": 2/)

  const refusedClose = await call("close_task", { id: created.id })
  assert.match(refusedClose, /focus steps remain unfinished/i)

  await call("update_task", {
    id: created.id,
    focusStep: { step: 2, action: "skip", reason: "Skipped in MCP test." },
  })
  const closed = JSON.parse(await call("close_task", { id: created.id })) as { status: string }
  assert.equal(closed.status, "resolved")
})

test("SRQ-RAT-181/182: CLI task create/claim/focus-step/show/close end-to-end", async () => {
  seedBatchFocusCatalog()
  const store = new MemoryStore()
  const session = "ses_cli_focus"

  const created = await runCliCapture(
    [
      "task",
      "create",
      "--project",
      "rattorney",
      "--title",
      "CLI focus task",
      "--task-focus",
      JSON.stringify([
        { label: "Explore", profile: "explore" },
        { label: "Verify", profile: "verify-and-test" },
      ]),
    ],
    store,
  )
  assert.equal(created.code, 0, created.err)
  const id = (parseMarkedJson(created.out) as { id: string }).id

  const claimed = await runCliCapture(["task", "claim", id, "--session", session], store)
  assert.equal(claimed.code, 0, claimed.err)

  const shown = await runCliCapture(["task", "show", id, "--md"], store)
  assert.equal(shown.code, 0, shown.err)
  assert.match(shown.out, /## Task focus/)
  assert.match(shown.out, /#1 Explore \(active\)/)

  const step1 = await runCliCapture(
    ["task", "focus-step", id, "--session", session, "--action", "conclude", "--step", "1", "--evidence", "Done 1"],
    store,
  )
  assert.equal(step1.code, 0, step1.err)

  const step2 = await runCliCapture(
    ["task", "focus-step", id, "--session", session, "--action", "skip", "--reason", "N/A"],
    store,
  )
  assert.equal(step2.code, 0, step2.err)

  const closed = await runCliCapture(["task", "close", id, "--session", session], store)
  assert.equal(closed.code, 0, closed.err)
})
}

// --- task-focus-lifecycle.test.ts ---
{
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
}
