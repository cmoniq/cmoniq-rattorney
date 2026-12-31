import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readFocus } from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  type JsonRpcResponse,
  MemoryStore,
  type RattorneyMcpDeps,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import { publishCatalog } from "./seed-focus-catalog.js"

function makeFocusHarness(t: test.TestContext, session: string) {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-focus-unload-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const machine = publishCatalog(
    dir,
    ["domain:general-development", "domain:testing-and-reliability", "skill:repro-first-bugfix"],
    { "batch-bugfix": ["domain:general-development", "domain:testing-and-reliability", "skill:repro-first-bugfix"] },
  )
  const env: NodeJS.ProcessEnv = { ...process.env, ...machine, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const cwd = mkdtempSync(join(tmpdir(), "rattorney-focus-unload-cwd-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const work = new WorkEngine(store, undefined, { env, publishFocus: () => {} })
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: cwd,
    focusEnv: env,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })
  const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: session, env, warn: () => {} }
  return { env, engine, work, hook, mcpDeps }
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>, id = 1): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse | null
  assert.ok(res, "expected MCP response")
  const result = res.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ""
}

test("t-a57b35 / SRQ-RAT-175: file-write advisory after focus unload names the task, step, and focus_work without blocking", async (t) => {
  const session = "ses-unload-reason"
  const { env, engine, work, hook, mcpDeps } = makeFocusHarness(t, session)

  await engine.recordPrompt({ session, prompt: "Work through tasks" })
  await engine.recordReading({
    session,
    requests: [{ title: "Work tasks", "requested-action": "Implement fixes", "expected-result": "Fixes pass" }],
  })

  // 1. Focus unloaded by concluding the final focus step of a task -> one-time advisory naming task & step.
  const focusedTask = await work.createTask({
    title: "Fix focus gate",
    project: "rattorney",
    taskFocus: [{ label: "Implement bugfix", profile: "batch-bugfix" }],
  })
  assert.ok(focusedTask.ok && focusedTask.value)
  assert.equal((await work.claimTask({ taskId: focusedTask.value.id, sessionId: session })).ok, true)
  await callMcp(mcpDeps, "update_task", {
    session,
    id: focusedTask.value.id,
    focusStep: { action: "conclude", evidence: "done" },
  })
  assert.equal(readFocus(session, env), undefined)

  const afterStep = await hook.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: session,
    tool: "edit_file",
    path: "src/app.ts",
  })
  assert.equal(afterStep.length, 1)
  assert.equal(afterStep[0]?.kind, "say")
  if (afterStep[0]?.kind === "say") {
    assert.match(afterStep[0].text, /unloaded/i)
    assert.ok(afterStep[0].text.includes(focusedTask.value.id), "advisory names the task that unloaded focus")
    assert.match(afterStep[0].text, /#1\s+\(Implement bugfix\)/, "advisory names the step that unloaded focus")
    assert.match(afterStep[0].text, /focus_work/, "advisory names focus_work as the way out")
  }
  // Repeat write in same unloaded work boundary stays silent (deduplicated).
  assert.deepEqual(
    await hook.handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "edit_file", path: "src/app.ts" }),
    [],
  )

  // 2. Setting focus via focus_work clears the unload reason; claiming a plain task without project targets records a new claim unload advisory.
  await callMcp(mcpDeps, "focus_work", { session, profile: "batch-bugfix" }, 2)
  assert.deepEqual(
    await hook.handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "edit_file", path: "src/app.ts" }),
    [],
  )

  const plainTask = await work.createTask({ title: "Plain task without focus", project: "rattorney" })
  assert.ok(plainTask.ok && plainTask.value)
  assert.equal((await work.claimTask({ taskId: plainTask.value.id, sessionId: session })).ok, true)

  const afterPlainClaim = await hook.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: session,
    tool: "edit_file",
    path: "src/app.ts",
  })
  assert.equal(afterPlainClaim.length, 1)
  assert.equal(afterPlainClaim[0]?.kind, "say")
  if (afterPlainClaim[0]?.kind === "say") {
    assert.match(afterPlainClaim[0].text, /unloaded/i)
    assert.ok(afterPlainClaim[0].text.includes(plainTask.value.id), "advisory names the claimed task")
    assert.match(afterPlainClaim[0].text, /focus_work/, "advisory names focus_work as the way out")
  }
})
