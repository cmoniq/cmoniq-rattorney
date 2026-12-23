import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readFocus, writeAbilityCatalog, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import {
  createReadBudgetTool,
  createSessionContractTool,
  evaluateFocusWriteGate,
  handleRattorneyMcpRequest,
  MemoryStore,
  RATTORNEY_MCP_SERVER,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { runLockedFocusWork } from "../src/adapters/mcp-focus-work.js"
import { readTaskFocusLock } from "../src/core/task-focus.js"

function makeFocusEnv(t: test.TestContext, seedCatalog = true): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-focus-gate-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...process.env, CMONIQ_WORK_FOCUS_STATE_DIR: dir, RATTORNEY_CONTRACT_PUBLISH: "off" }
  if (seedCatalog) {
    writeAbilityCatalog(
      ["domain:general-development", "domain:requirements-engineering", "skill:implement-features", "skill:req-house-style"],
      env,
      {
        "audit-srq": ["domain:requirements-engineering", "skill:req-house-style"],
        "batch-implement": ["domain:general-development", "skill:implement-features"],
      },
    )
  }
  return env
}

function makeHarness(t: test.TestContext, session: string, seedCatalog = true) {
  const env = makeFocusEnv(t, seedCatalog)
  const cwd = mkdtempSync(join(tmpdir(), "rattorney-focus-cwd-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const published: Array<{ session: string; abilities: readonly string[]; unloaded?: boolean }> = []
  const logs: string[] = []
  const work = new WorkEngine(store, undefined, {
    env,
    publishFocus: (s, f) => { published.push({ session: s, abilities: f.abilities, unloaded: f.unloaded }) },
  })
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: cwd,
    focusEnv: env,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    log: (line) => logs.push(line),
  })
  const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: session, env, warn: () => {} }
  return { env, cwd, store, engine, work, hook, mcpDeps, published, logs }
}

function toolText(res: JsonRpcResponse | null): string {
  assert.ok(res, "expected MCP response")
  const result = res.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ""
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>, id = 1): Promise<string> {
  return toolText(await handleRattorneyMcpRequest({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, deps))
}

test("SRQ-RAT-175: evaluateFocusWriteGate allows chat, disabled, missing catalog, explicit none, and taskFocus lock", () => {
  const catalog = { abilities: ["domain:general-development"], focusProfiles: { dev: ["domain:general-development"] } }
  assert.deepEqual(evaluateFocusWriteGate({ enabled: false, catalog, openRequestIds: ["r1"], focus: undefined, taskFocusLock: undefined, sessionId: "s1" }), { allowed: true })
  assert.deepEqual(evaluateFocusWriteGate({ enabled: true, catalog: undefined, openRequestIds: ["r1"], focus: undefined, taskFocusLock: undefined, sessionId: "s1" }), { allowed: true })
  assert.deepEqual(evaluateFocusWriteGate({ enabled: true, catalog, openRequestIds: [], focus: undefined, taskFocusLock: undefined, sessionId: "s1" }), { allowed: true })
  assert.deepEqual(
    evaluateFocusWriteGate({
      enabled: true,
      catalog,
      openRequestIds: ["r1"],
      focus: { requests: [], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 },
      taskFocusLock: { taskId: "task:1", stepIndex: 1, stepLabel: "Build", requiredAbilities: ["domain:general-development"] },
      sessionId: "s1",
    }),
    { allowed: true },
  )
  assert.deepEqual(
    evaluateFocusWriteGate({
      enabled: true,
      catalog,
      openRequestIds: ["r1"],
      focus: { requests: ["r1"], abilities: [], setAt: 1, toolCalls: 0 },
      taskFocusLock: undefined,
      sessionId: "s1",
    }),
    { allowed: true },
  )
})

test("SRQ-RAT-175: reads stay ungated, unfocused write refuses with menu, focus_work auto-binds open requests", async (t) => {
  const session = "ses-focus-auto"
  const { env, engine, hook, mcpDeps, logs } = makeHarness(t, session)
  const budget = createReadBudgetTool({ engine, limit: 2 })

  await engine.recordPrompt({ session, prompt: "Implement helper" })
  assert.deepEqual(
    await budget.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "mcp__rattorney__focus_work" }),
    [],
  )

  const readOut = await callMcp(mcpDeps, "read_request", {
    session,
    requests: [{ title: "Add helper", "requested-action": "Add helper function", "expected-result": "Helper exists" }],
  })
  assert.match(readOut, /Focus reminder:/)
  assert.match(readOut, /Focus profiles: audit-srq, batch-implement\./)
  assert.match(readOut, /Craft domains: domain:general-development/)

  assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "read_file", path: "src/app.ts" }), [])

  const denied = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/app.ts" })
  assert.equal(denied.length, 1)
  assert.equal(denied[0].kind, "refuse")
  if (denied[0].kind === "refuse") {
    assert.match(denied[0].reason, /focus_work/)
    assert.match(denied[0].reason, /audit-srq, batch-implement/)
    assert.match(denied[0].reason, /none: true/)
  }
  assert.ok(logs.some((line) => line.includes("focus gate denied") && line.includes("kind=missing")))

  const focusOut = await callMcp(mcpDeps, "focus_work", { session, profile: "batch-implement" }, 2)
  assert.match(focusOut, /domain:general-development/)
  assert.equal(readFocus(session, env)?.requests.length, 1)

  assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/app.ts" }), [])
})

test("SRQ-RAT-175: read_request focus applies atomically, refuses invalid focus before saving, and expires on rollover", async (t) => {
  const session = "ses-reading-focus"
  const { env, engine, hook, mcpDeps } = makeHarness(t, session)
  await engine.recordPrompt({ session, prompt: "Two tasks" })

  const badOut = await callMcp(mcpDeps, "read_request", {
    session,
    focus: { profile: "nonexistent" },
    requests: [{ title: "First", "requested-action": "Do first", "expected-result": "First done" }],
  })
  assert.match(badOut, /Unknown focus profile "nonexistent"/)
  assert.equal((await engine.governingRecord(session))?.requests.length, 0)

  const okOut = await callMcp(mcpDeps, "read_request", {
    session,
    focus: { none: true },
    requests: [
      { title: "First", "requested-action": "Do first", "expected-result": "First done" },
      { title: "Second", "requested-action": "Do second", "expected-result": "Second done" },
    ],
  }, 2)
  assert.doesNotMatch(okOut, /Focus reminder:/)
  const [r1, r2] = (await engine.governingRecord(session))!.requests.map((r) => r.id)
  assert.deepEqual(readFocus(session, env)?.abilities, [])
  assert.deepEqual(readFocus(session, env)?.requests, [r1, r2])

  // Narrow focus to r1 only, then validate r1 -> focus is stale for remaining open r2.
  writeFocus(session, { requests: [r1], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 }, env)
  await engine.recordValidation({ session, requestId: r1, verdict: "completed", evidence: "done" })

  const stale = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/b.ts" })
  assert.equal(stale.length, 1)
  assert.equal(stale[0].kind, "refuse")
  if (stale[0].kind === "refuse") assert.match(stale[0].reason, /stale/)
  assert.ok(r2)
})

test("SRQ-RAT-175 + SRQ-RAT-182: non-taskFocus claim clears focus while taskFocus claim stays fresh and enforces lock", async (t) => {
  const session = "ses-task-interop"
  const { env, engine, work, hook, mcpDeps, published } = makeHarness(t, session)
  await engine.recordPrompt({ session, prompt: "Work on task" })
  const rec = await engine.recordReading({
    session,
    requests: [{ title: "Task work", "requested-action": "Do task", "expected-result": "Done" }],
  })
  writeFocus(session, { requests: [rec.raisedIds![0]], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 }, env)

  const plainTask = await work.createTask({ title: "Plain task", project: "rattorney" })
  assert.ok(plainTask.ok && plainTask.value)
  await work.claimTask({ taskId: plainTask.value.id, sessionId: session })
  assert.equal(readFocus(session, env), undefined)
  assert.equal(published.at(-1)?.unloaded, true)

  const blocked = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/x.ts" })
  assert.equal(blocked[0]?.kind, "refuse")

  const focusTask = await work.createTask({
    title: "Focused task",
    project: "rattorney",
    taskFocus: [{ label: "Audit", profile: "audit-srq" }],
  })
  assert.ok(focusTask.ok && focusTask.value)
  await work.claimTask({ taskId: focusTask.value.id, sessionId: session })
  assert.ok(readTaskFocusLock(session, env))
  assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/x.ts" }), [])

  const noneDenied = runLockedFocusWork({ none: true }, { session, env })
  assert.equal(noneDenied.ok, false)
  assert.match(noneDenied.text, /cannot drop mandatory abilities/)

  await engine.recordPrompt({ session, prompt: "Follow-up on focused task" })
  const dropOut = await callMcp(mcpDeps, "read_request", {
    session,
    focus: { abilities: ["domain:general-development"] },
    requests: [{ title: "Continue", "requested-action": "Continue audit", "expected-result": "Audited" }],
  }, 3)
  assert.match(dropOut, /cannot drop mandatory abilities/)

  const okOut = await callMcp(mcpDeps, "read_request", {
    session,
    requests: [{ title: "Continue", "requested-action": "Continue audit", "expected-result": "Audited" }],
  }, 4)
  assert.doesNotMatch(okOut, /Focus reminder:/)
})

test("SRQ-AIA-013 + Codex wiring: tools/list shows dynamic menu, hides focus without catalog, Codex includes focus_work", async (t) => {
  const { mcpDeps } = makeHarness(t, "ses-list", true)
  const listRes = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, mcpDeps)
  const tools = (listRes!.result as { tools: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  const focusTool = tools.find((item) => item.name === "focus_work")
  assert.ok(focusTool)
  assert.match(focusTool.description ?? "", /Focus profiles: audit-srq, batch-implement\./)
  assert.match(focusTool.description ?? "", /Craft domains: domain:general-development/)
  assert.ok(tools.find((item) => item.name === "read_request")?.inputSchema?.properties?.focus)

  const emptyEnv = makeFocusEnv(t, false)
  const emptyList = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { ...mcpDeps, env: emptyEnv })
  const emptyTools = (emptyList!.result as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  assert.equal(emptyTools.some((item) => item.name === "focus_work"), false)
  assert.equal(emptyTools.find((item) => item.name === "read_request")?.inputSchema?.properties?.focus, undefined)
  assert.ok(RATTORNEY_MCP_SERVER.ideOverrides?.codex?.enabledTools?.includes("focus_work"))
})
