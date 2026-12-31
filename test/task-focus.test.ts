import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleRattorneyMcpRequest, MemoryStore, RequestContractEngine, WorkEngine } from "../src/index.js"
import { type AbilityCatalogData, type PublishedFocusState, readTaskFocusLock } from "../src/core/task-focus.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { publishCatalog, seedBatchFocusCatalog } from "./seed-focus-catalog.js"
import { readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { runLockedFocusWork } from "../src/adapters/mcp-focus-work.js"

// --- task-focus.test.ts (WF-RAT-06) ---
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

// --- SRQ-RAT-181: Authoring, validation, and creation gate -------------------

test("SRQ-RAT-181: creates and updates tasks with legacy profile/abilities normalized to required without freezing resolvedAbilities", async (t) => {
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
  assert.equal(created.warning, undefined)
  const steps = created.value.taskFocus ?? []
  assert.equal(steps.length, 3)
  assert.deepEqual(steps[0].required, { profile: "explore" })
  assert.equal(steps[0].resolvedAbilities, undefined)
  assert.equal(steps[0].profile, undefined)
  assert.equal(steps[0].status, "pending")
  assert.deepEqual(steps[1].required, {
    profile: "implement",
    abilities: ["reminder:simplicity-first", "skill:implement-features"],
  })
  assert.equal(steps[1].resolvedAbilities, undefined)
  assert.deepEqual(steps[2].required, { abilities: ["domain:testing-and-reliability"] })

  const updated = await work.updateTask(created.value.id, {
    taskFocus: [
      {
        label: "Single audit step",
        requiredEvidence: "Audit report stored with 0 unresolved drift items",
        required: { profile: "audit-srq" },
        recommended: { abilities: ["reminder:simplicity-first"] },
      },
    ],
  })
  assert.ok(updated.ok && updated.value, updated.detail)
  assert.equal(updated.value.taskFocus?.length, 1)
  assert.equal(updated.value.taskFocus?.[0].requiredEvidence, "Audit report stored with 0 unresolved drift items")
  assert.deepEqual(updated.value.taskFocus?.[0].required, { profile: "audit-srq" })
  assert.deepEqual(updated.value.taskFocus?.[0].recommended, { abilities: ["reminder:simplicity-first"] })
  assert.equal(updated.value.taskFocus?.[0].resolvedAbilities, undefined)
})

test("SRQ-RAT-181: validates step syntax strictly, allows pure steps with no abilities.json, and warns on locally absent catalog entries", async (t) => {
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
  assert.match(noLabel.detail ?? "", /taskFocus\[0\]\.label/i)
  assert.match(noLabel.detail ?? "", /label is empty/i)

  const longLabel = await work.createTask({
    title: "Oversized label",
    project: "rattorney",
    taskFocus: [{ label: "x".repeat(241) }],
  })
  assert.equal(longLabel.ok, false)
  assert.match(longLabel.detail ?? "", /240 characters/i)

  const nulEvidence = await work.createTask({
    title: "NUL evidence",
    project: "rattorney",
    taskFocus: [{ label: "Check", requiredEvidence: "bad\0evidence" }],
  })
  assert.equal(nulEvidence.ok, false)
  assert.match(nulEvidence.detail ?? "", /NUL byte/i)

  const unknownStepKey = await work.createTask({
    title: "Unknown step key",
    project: "rattorney",
    taskFocus: [{ label: "Check", bogus: true } as never],
  })
  assert.equal(unknownStepKey.ok, false)
  assert.match(unknownStepKey.detail ?? "", /unknown field "bogus"/i)

  const emptyCapRef = await work.createTask({
    title: "Empty required object",
    project: "rattorney",
    taskFocus: [{ label: "Check", required: {} }],
  })
  assert.equal(emptyCapRef.ok, false)
  assert.match(emptyCapRef.detail ?? "", /at least one of profile or abilities/i)

  const duplicateProfile = await work.createTask({
    title: "Duplicate profile",
    project: "rattorney",
    taskFocus: [{ label: "Check", profile: "explore", required: { profile: "implement" } }],
  })
  assert.equal(duplicateProfile.ok, false)
  assert.match(duplicateProfile.detail ?? "", /both top-level profile and required\.profile/i)

  const duplicateAbilities = await work.createTask({
    title: "Duplicate abilities",
    project: "rattorney",
    taskFocus: [
      {
        label: "Check",
        abilities: ["skill:explore-and-archive"],
        required: { abilities: ["skill:implement-features"] },
      },
    ],
  })
  assert.equal(duplicateAbilities.ok, false)
  assert.match(duplicateAbilities.detail ?? "", /both top-level abilities and required\.abilities/i)

  const badProfileSyntax = await work.createTask({
    title: "Bad profile syntax",
    project: "rattorney",
    taskFocus: [{ label: "Check", required: { profile: "has spaces" } }],
  })
  assert.equal(badProfileSyntax.ok, false)
  assert.match(badProfileSyntax.detail ?? "", /whitespace/i)

  const badAbilitySyntax = await work.createTask({
    title: "Bad ability syntax",
    project: "rattorney",
    taskFocus: [{ label: "Check", recommended: { abilities: ["invalid:foo"] } }],
  })
  assert.equal(badAbilitySyntax.ok, false)
  assert.match(badAbilitySyntax.detail ?? "", /\^\(domain\|target\|use\|reminder\|skill\):/)

  // When local abilities.json IS present and omits a declared profile or ability, still store the task
  // with a non-blocking warning naming the absent entries and valid local catalog names.
  const warnProfile = await work.createTask({
    title: "Cross-machine profile",
    project: "rattorney",
    taskFocus: [{ label: "Remote step", required: { profile: "nonexistent-profile" } }],
  })
  assert.ok(warnProfile.ok && warnProfile.value, warnProfile.detail)
  assert.match(warnProfile.warning ?? "", /nonexistent-profile/)
  assert.match(warnProfile.warning ?? "", /audit-srq/)
  assert.match(warnProfile.warning ?? "", /explore/)

  const warnAbility = await work.createTask({
    title: "Cross-machine ability",
    project: "rattorney",
    taskFocus: [{ label: "Remote ability", recommended: { abilities: ["skill:made-up-skill"] } }],
  })
  assert.ok(warnAbility.ok && warnAbility.value, warnAbility.detail)
  assert.match(warnAbility.warning ?? "", /skill:made-up-skill/)
  assert.match(warnAbility.warning ?? "", /domain:general-development/)

  // Pure ordered steps and capability-bearing steps both create cleanly when abilities.json is absent.
  const store = new MemoryStore()
  const noCatalogWork = new WorkEngine(store, undefined, { env, readCatalog: () => undefined })
  const pureCreated = await noCatalogWork.createTask({
    title: "Pure steps without catalog",
    project: "rattorney",
    batch: { model: "minimax-m3.1-flash", roomEstimate: 0.1 },
    taskFocus: [
      {
        label: "Verify migration against a copy",
        requiredEvidence: "Dry-run log and row counts from a copy",
      },
      {
        label: "Document the migration",
      },
    ],
  })
  assert.ok(pureCreated.ok && pureCreated.value, pureCreated.detail)
  assert.equal(pureCreated.warning, undefined)
  assert.equal(pureCreated.value.taskFocus?.length, 2)
  assert.equal(pureCreated.value.taskFocus?.[0].requiredEvidence, "Dry-run log and row counts from a copy")
  assert.equal(pureCreated.value.taskFocus?.[0].required, undefined)
  assert.equal(pureCreated.value.taskFocus?.[0].recommended, undefined)

  const capNoCatalog = await noCatalogWork.createTask({
    title: "Capability step without catalog",
    project: "rattorney",
    taskFocus: [{ label: "Explore", required: { profile: "explore" } }],
  })
  assert.ok(capNoCatalog.ok && capNoCatalog.value, capNoCatalog.detail)
  assert.equal(capNoCatalog.warning, undefined)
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
  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_mcp_focus",
    env,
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
  assert.match(refusedDrop, /Pass every required ability of the step: abilities: \["/)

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

test("SRQ-RAT-181/182: CLI task create/claim/focus-step/show/close end-to-end", async (t) => {
  seedBatchFocusCatalog(t)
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
