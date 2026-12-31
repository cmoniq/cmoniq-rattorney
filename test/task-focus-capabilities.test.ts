import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFocus } from "@cmoniq/cmoniq-ide-adapter"
import { handleRattorneyMcpRequest, MemoryStore, RequestContractEngine, WorkEngine } from "../src/index.js"
import { type AbilityCatalogData, type PublishedFocusState, readTaskFocusLock } from "../src/core/task-focus.js"
import { runLockedFocusWork } from "../src/adapters/mcp-focus-work.js"
import { publishCatalog } from "./seed-focus-catalog.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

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
  const dir = mkdtempSync(join(tmpdir(), "rattorney-task-focus-cap-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const machine = publishCatalog(dir, CATALOG.abilities, CATALOG.focusProfiles)
  return { ...process.env, ...machine, RATTORNEY_CONTRACT_PUBLISH: "off" }
}

test("SRQ-RAT-181/182: pure ordered steps create, read, claim, advance, validate, and close completely without abilities.json", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-no-catalog-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    CMONIQ_WORK_FOCUS_STATE_DIR: join(dir, "focus-empty"),
    CMONIQ_TOOLS_FILE: join(dir, "no-tools.json"),
    RATTORNEY_CONTRACT_PUBLISH: "off",
  }
  const store = new MemoryStore()
  const published: Array<{ session: string; focus: PublishedFocusState }> = []
  const work = new WorkEngine(store, undefined, {
    env,
    readCatalog: () => undefined,
    publishFocus: (session, focus) => {
      published.push({ session, focus })
    },
  })
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_no_catalog",
    env,
    warn: () => {},
  }
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )
    const result = res?.result as { content?: Array<{ type: string; text?: string }> }
    return result.content?.[0]?.text ?? ""
  }

  // MCP tools/list keeps taskFocus and focusStep even with no abilities.json / rizzstructions.
  const listedTools = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps)
  const tools = (listedTools?.result as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  const createTool = tools.find((entry) => entry.name === "create_task")
  const updateTool = tools.find((entry) => entry.name === "update_task")
  assert.ok(createTool?.inputSchema?.properties?.taskFocus, "create_task exposes taskFocus without catalog")
  assert.ok(updateTool?.inputSchema?.properties?.taskFocus, "update_task exposes taskFocus without catalog")
  assert.ok(updateTool?.inputSchema?.properties?.focusStep, "update_task exposes focusStep without catalog")

  const created = parseMarkedJson(
    await call("create_task", {
      title: "Pure step task",
      project: "rattorney",
      taskFocus: [
        { label: "Verify migration against a copy", requiredEvidence: "Dry-run log and row counts from a copy" },
        { label: "Document migration" },
      ],
    }),
  ) as { id: string }

  const shown = parseMarkedJson(await call("get_task", { id: created.id })) as {
    taskFocus: Array<{ label: string; requiredEvidence?: string; status: string }>
    missingRequiredCapabilities?: unknown
  }
  assert.equal(shown.taskFocus.length, 2)
  assert.equal(shown.taskFocus[0].requiredEvidence, "Dry-run log and row counts from a copy")
  assert.equal(shown.missingRequiredCapabilities, undefined)

  // CLI task show --md renders pure steps cleanly without crashing on absent resolvedAbilities.
  const prevFocusDir = process.env.CMONIQ_WORK_FOCUS_STATE_DIR
  process.env.CMONIQ_WORK_FOCUS_STATE_DIR = join(dir, "focus-empty")
  try {
    const md = await runCliCapture(["task", "show", created.id, "--md"], store)
    assert.equal(md.code, 0, md.err)
    assert.match(md.out, /#1 Verify migration against a copy \(pending\) \(required evidence: Dry-run log and row counts from a copy\)/)
    assert.match(md.out, /#2 Document migration \(pending\)/)
  } finally {
    if (prevFocusDir === undefined) delete process.env.CMONIQ_WORK_FOCUS_STATE_DIR
    else process.env.CMONIQ_WORK_FOCUS_STATE_DIR = prevFocusDir
  }

  // Claim activates Step 1 unlocked and publishes unloaded focus.
  const claimed = await work.claimTask({ taskId: created.id, sessionId: "ses_no_catalog" })
  assert.ok(claimed.ok && claimed.value, claimed.detail)
  assert.equal(claimed.value.taskFocus?.[0].status, "active")
  assert.equal(readTaskFocusLock("ses_no_catalog", env), undefined)
  assert.equal(readFocus("ses_no_catalog", env), undefined)
  assert.deepEqual(published.at(-1), { session: "ses_no_catalog", focus: { abilities: [], unloaded: true } })

  // Strict evidence & order rules still apply without catalog.
  const noEvidence = await work.updateFocusStep({
    taskId: created.id,
    action: "conclude",
    evidence: "  ",
    sessionId: "ses_no_catalog",
  })
  assert.equal(noEvidence.ok, false)

  const step1 = await work.updateFocusStep({
    taskId: created.id,
    step: 1,
    action: "conclude",
    evidence: "Dry-run log: 42 rows matched 0 diffs.",
    sessionId: "ses_no_catalog",
  })
  assert.ok(step1.ok && step1.value)
  assert.equal(step1.value.taskFocus?.[0].status, "completed")
  assert.equal(step1.value.taskFocus?.[1].status, "active")

  const step2 = await work.updateFocusStep({
    taskId: created.id,
    step: 2,
    action: "skip",
    reason: "Docs already updated.",
    sessionId: "ses_no_catalog",
  })
  assert.ok(step2.ok && step2.value)

  const closed = await work.closeTask({ taskId: created.id, resolution: "completed", sessionId: "ses_no_catalog" })
  assert.ok(closed.ok && closed.value)
  assert.equal(closed.value.status, "resolved")
})

test("SRQ-RAT-182: pre-claim missingRequiredCapabilities on list/ready/show, claim refusal with reassignment, and non-blocking recommended", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const store = new MemoryStore()
  const work = new WorkEngine(store, undefined, { env })
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_cap_check",
    env,
    warn: () => {},
  }
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const res = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )
    const result = res?.result as { content?: Array<{ type: string; text?: string }> }
    return result.content?.[0]?.text ?? ""
  }

  // Task with Step 1 available and Step 2 requiring an unavailable profile + ability.
  const incapable = await work.createTask({
    title: "Needs GPU profile",
    project: "rattorney",
    taskFocus: [
      { label: "Prepare", required: { profile: "explore" } },
      {
        label: "Run special check",
        required: { profile: "gpu-bench", abilities: ["skill:gpu-profiler"] },
      },
    ],
  })
  assert.ok(incapable.ok && incapable.value)

  // Task with ONLY unavailable recommended capabilities (should NEVER block or report missing).
  const recOnly = await work.createTask({
    title: "Optional help only",
    project: "rattorney",
    taskFocus: [
      {
        label: "Work with optional tips",
        recommended: { profile: "nonexistent-rec", abilities: ["skill:nonexistent-tip", "reminder:simplicity-first"] },
      },
    ],
  })
  assert.ok(recOnly.ok && recOnly.value)

  // list_tasks and list_ready_tasks report missingRequiredCapabilities on incapable task while keeping isReady: true.
  const readyList = JSON.parse(await call("list_ready_tasks")) as Array<{
    id: string
    isReady?: boolean
    missingRequiredCapabilities?: Array<{ step: number; missingProfiles: string[]; missingAbilities: string[] }>
    reassignmentHint?: string
  }>
  const readyIncapable = readyList.find((item) => item.id === incapable.value!.id)
  assert.ok(readyIncapable)
  assert.equal(readyIncapable.isReady, true)
  assert.equal(readyIncapable.missingRequiredCapabilities?.length, 1)
  assert.equal(readyIncapable.missingRequiredCapabilities?.[0].step, 2)
  assert.deepEqual(readyIncapable.missingRequiredCapabilities?.[0].missingProfiles, ["gpu-bench"])
  assert.deepEqual(readyIncapable.missingRequiredCapabilities?.[0].missingAbilities, ["skill:gpu-profiler"])
  assert.match(readyIncapable.reassignmentHint ?? "", /rattorney task handoff/i)

  const readyRecOnly = readyList.find((item) => item.id === recOnly.value!.id)
  assert.ok(readyRecOnly)
  assert.equal(readyRecOnly.isReady, true)
  assert.equal(readyRecOnly.missingRequiredCapabilities, undefined)
  assert.equal(readyRecOnly.reassignmentHint, undefined)

  // get_task also surfaces missingRequiredCapabilities and reassignmentHint.
  const shown = parseMarkedJson(await call("get_task", { id: incapable.value.id })) as {
    missingRequiredCapabilities?: Array<{ step: number }>
    reassignmentHint?: string
  }
  assert.equal(shown.missingRequiredCapabilities?.length, 1)
  assert.match(shown.reassignmentHint ?? "", /handoff/i)

  // claim_task refuses WITHOUT granting a lease or changing status, naming missing capabilities + reassignment paths.
  const refusedClaim = await work.claimTask({ taskId: incapable.value.id, sessionId: "ses_cap_check" })
  assert.equal(refusedClaim.ok, false)
  assert.equal(refusedClaim.reason, "missing-capabilities")
  assert.match(refusedClaim.detail ?? "", /step #2 \(Run special check\)/)
  assert.match(refusedClaim.detail ?? "", /gpu-bench/)
  assert.match(refusedClaim.detail ?? "", /skill:gpu-profiler/)
  assert.match(refusedClaim.detail ?? "", /Leave .* unclaimed/i)
  assert.match(refusedClaim.detail ?? "", /rattorney task handoff/i)
  assert.match(refusedClaim.detail ?? "", /recommended/i)
  const untouched = await work.getTask(incapable.value.id)
  assert.equal(untouched?.status, "open")
  assert.equal(untouched?.claim, undefined)

  // Claiming recommended-only task succeeds, delivers available recommended ability, stays unlocked, and allows dropping it.
  const recClaimed = await work.claimTask({ taskId: recOnly.value.id, sessionId: "ses_rec" })
  assert.ok(recClaimed.ok && recClaimed.value, recClaimed.detail)
  assert.deepEqual(readFocus("ses_rec", env)?.abilities, ["reminder:simplicity-first"])
  assert.equal(readTaskFocusLock("ses_rec", env), undefined)
  const dropRec = runLockedFocusWork({ none: true }, { session: "ses_rec", env })
  assert.equal(dropRec.ok, true)
})

test("SRQ-RAT-182: required-only lower-bound lock allows dropping recommended abilities, preserves legacy locks, and handles mid-task catalog loss", async (t) => {
  const env = makeIsolatedFocusEnv(t)
  const store = new MemoryStore()
  let activeCatalog: AbilityCatalogData | undefined = CATALOG
  const published: Array<{ session: string; focus: PublishedFocusState }> = []
  const work = new WorkEngine(store, undefined, {
    env,
    readCatalog: () => activeCatalog,
    publishFocus: (session, focus) => {
      published.push({ session, focus })
    },
  })

  // 1. Step with both required + recommended: lock enforces required only; recommended can be dropped.
  const mixed = await work.createTask({
    title: "Required plus recommended",
    project: "rattorney",
    taskFocus: [
      {
        label: "Step 1",
        required: { profile: "explore" },
        recommended: { abilities: ["reminder:simplicity-first"] },
      },
      {
        label: "Step 2",
        required: { profile: "verify" },
      },
    ],
  })
  assert.ok(mixed.ok && mixed.value)
  const claimed = await work.claimTask({ taskId: mixed.value.id, sessionId: "ses_mixed" })
  assert.ok(claimed.ok && claimed.value)
  assert.deepEqual(readFocus("ses_mixed", env)?.abilities, [
    "skill:explore-and-archive",
    "reminder:simplicity-first",
  ])
  assert.deepEqual(readTaskFocusLock("ses_mixed", env)?.requiredAbilities, ["skill:explore-and-archive"])

  // Dropping recommended ability while keeping required succeeds.
  const dropRecommended = runLockedFocusWork(
    { abilities: ["skill:explore-and-archive"] },
    { session: "ses_mixed", env },
  )
  assert.equal(dropRecommended.ok, true)

  // Dropping required ability is still strictly refused.
  const dropRequired = runLockedFocusWork(
    { abilities: ["reminder:simplicity-first"] },
    { session: "ses_mixed", env },
  )
  assert.equal(dropRequired.ok, false)
  assert.match(dropRequired.text, /skill:explore-and-archive/)

  // 2. Mid-task catalog disappearance between Step 1 and Step 2:
  // Step 1 outcome is preserved, Step 2 activates unlocked, and missing capabilities + reassignment hint are returned.
  activeCatalog = undefined
  const transitioned = await work.updateFocusStep({
    taskId: mixed.value.id,
    step: 1,
    action: "conclude",
    evidence: "Step 1 verified before catalog vanished.",
    sessionId: "ses_mixed",
  })
  assert.ok(transitioned.ok && transitioned.value)
  assert.equal(transitioned.value.taskFocus?.[0].status, "completed")
  assert.equal(transitioned.value.taskFocus?.[0].evidence, "Step 1 verified before catalog vanished.")
  assert.equal(transitioned.value.taskFocus?.[1].status, "active")
  assert.equal(readTaskFocusLock("ses_mixed", env), undefined)
  assert.equal(readFocus("ses_mixed", env), undefined)
  assert.equal(transitioned.missingRequiredCapabilities?.length, 1)
  assert.equal(transitioned.missingRequiredCapabilities?.[0].step, 2)
  assert.equal(transitioned.missingRequiredCapabilities?.[0].catalogAbsent, true)
  assert.match(transitioned.reassignmentHint ?? "", /rattorney task handoff/i)
  assert.deepEqual(published.at(-1), { session: "ses_mixed", focus: { abilities: [], unloaded: true } })

  // 3. Legacy stored task carrying old profile/resolvedAbilities (without `required`) keeps mandatory lock.
  activeCatalog = CATALOG
  await store.putTask({
    id: "task:2026-12-30T10-00-00-000Z-legacy-lock",
    schemaVersion: 1,
    type: "task",
    title: "Legacy stored task",
    status: "open",
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    taskFocus: [
      {
        label: "Legacy Explore",
        profile: "explore",
        resolvedAbilities: ["skill:explore-and-archive"],
        status: "pending",
      },
    ],
  })
  const legacyClaim = await work.claimTask({
    taskId: "task:2026-12-30T10-00-00-000Z-legacy-lock",
    sessionId: "ses_legacy",
  })
  assert.ok(legacyClaim.ok)
  assert.deepEqual(readTaskFocusLock("ses_legacy", env)?.requiredAbilities, ["skill:explore-and-archive"])
})
