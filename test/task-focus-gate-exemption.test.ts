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
  const dir = mkdtempSync(join(tmpdir(), "rattorney-task-focus-exempt-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const machine = publishCatalog(
    dir,
    ["domain:general-development", "domain:testing-and-reliability", "skill:repro-first-bugfix"],
    { "batch-bugfix": ["domain:general-development", "domain:testing-and-reliability", "skill:repro-first-bugfix"] },
  )
  const env: NodeJS.ProcessEnv = { ...process.env, ...machine, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const cwd = mkdtempSync(join(tmpdir(), "rattorney-task-focus-cwd-"))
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
  return { env, cwd, store, engine, work, hook, mcpDeps }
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

test("t-a57b35 / SRQ-RAT-175: rattorney task writes via MCP and CLI pass focus check without advisory while file writes receive a one-time advisory", async (t) => {
  const session = "ses-multi-task-unload"
  const { env, cwd, store, engine, work, hook, mcpDeps } = makeFocusHarness(t, session)

  await engine.recordPrompt({ session, prompt: "Finish two claimed tasks" })
  await engine.recordReading({
    session,
    requests: [{ title: "Finish both tasks", "requested-action": "Conclude both tasks", "expected-result": "Both closed" }],
  })

  const first = await work.createTask({
    title: "First task",
    project: "rattorney",
    taskFocus: [{ label: "Fix bug", profile: "batch-bugfix" }],
    verification: [{ check: "tests pass" }],
  })
  const second = await work.createTask({
    title: "Second task",
    project: "rattorney",
    taskFocus: [{ label: "Fix second bug", profile: "batch-bugfix" }],
    verification: [{ check: "second tests pass" }],
  })
  assert.ok(first.ok && first.value && second.ok && second.value)

  // Claim both tasks; concluding first task's only focus step unloads session focus.
  assert.equal((await work.claimTask({ taskId: second.value.id, sessionId: session })).ok, true)
  assert.equal((await work.claimTask({ taskId: first.value.id, sessionId: session })).ok, true)
  const concluded = await callMcp(mcpDeps, "update_task", {
    session,
    id: first.value.id,
    focusStep: { action: "conclude", evidence: "verified" },
  })
  assert.match(concluded, /"completed": 1/)
  assert.equal(readFocus(session, env), undefined, "focus was unloaded after concluding last step")

  // Every rattorney task write via MCP tool (bare, opencode, and mcp__ prefixes) passes without calling focus_work.
  for (const toolName of [
    "update_task",
    "mcp__rattorney__update_task",
    "rattorney_update_task",
    "claim_task",
    "mcp__rattorney__claim_task",
    "release_task",
    "close_task",
    "create_task",
  ]) {
    const actions = await hook.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: session,
      tool: toolName,
      input: { id: second.value.id, focusStep: { action: "conclude", evidence: "done" } },
    })
    assert.deepEqual(actions, [], `${toolName} must pass focus gate without focus_work`)
  }

  // Concluding the second task's focus step, recording a verification check, and writing a note
  // all pass the focus gate and succeed through MCP without calling focus_work.
  for (const input of [
    { id: second.value.id, focusStep: { action: "conclude", evidence: "second verified" } },
    { id: second.value.id, verification: { index: 1, status: "passed", comment: "ok" } },
    { id: second.value.id, note: { text: "handoff note", kind: "info" } },
  ]) {
    assert.deepEqual(
      await hook.handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "update_task", input }),
      [],
    )
    const out = await callMcp(mcpDeps, "update_task", { session, ...input })
    assert.doesNotMatch(out, /^REFUSED:/i)
  }
  const secondAfter = await work.getTask(second.value.id)
  assert.equal(secondAfter?.taskFocus?.[0]?.status, "completed")
  assert.equal(secondAfter?.verification[0]?.status, "passed")
  assert.equal(secondAfter?.notes.length, 1)

  // Every rattorney task write via CLI passes without calling focus_work.
  for (const cmd of [
    `rattorney task focus-step ${second.value.id} --action conclude --evidence "verified" --session ${session}`,
    `rattorney task verify ${second.value.id} --index 1 --status passed --comment "ok" --session ${session}`,
    `rattorney task note ${second.value.id} --text "handoff" --kind info`,
    `rattorney task update ${second.value.id} --status blocked --session ${session}`,
    `rattorney task claim ${second.value.id} --session ${session}`,
    `rattorney task release ${second.value.id} --session ${session}`,
    `rattorney task close ${second.value.id} --session ${session}`,
  ]) {
    const actions = await hook.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: session,
      tool: "Bash",
      command: cmd,
    })
    assert.deepEqual(actions, [], `CLI "${cmd}" must pass focus gate without focus_work`)
  }

  // File writes and shell commands writing files receive a one-time advisory (never a hard focus refusal);
  // fresh hook instances prove each non-exempt write shape is recognized as a write needing advisory.
  for (const writeCall of [
    { tool: "edit_file", path: "src/app.ts" },
    { tool: "Bash", command: `rattorney task note ${second.value.id} --text "hi" > leaked.txt` },
    { tool: "Bash", command: `rattorney task note ${second.value.id} --text "hi" && touch src/file.ts` },
  ]) {
    const freshHook = createSessionContractTool({
      engine,
      store,
      defaultCwd: cwd,
      focusEnv: env,
      guardMode: () => "off",
      checkoutGuardMode: () => "off",
    })
    const res = await freshHook.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: session,
      ...writeCall,
    })
    assert.equal(res.length, 1, `expected advisory for ${writeCall.tool}`)
    assert.equal(res[0]?.kind, "say", `expected non-blocking advisory for ${writeCall.tool}`)
  }

  // Store-only CLI task commands also bypass the primary-checkout guard (like MCP WORK_TOOLS).
  const strictHook = createSessionContractTool({
    engine,
    store,
    defaultCwd: cwd,
    focusEnv: env,
    guardMode: () => "block",
    checkoutGuardMode: () => "block",
    resolveFacts: (dir) => ({ repoRoot: dir, repoCommon: join(dir, ".git"), gitDir: join(dir, ".git"), branch: "main", isPrimaryCheckout: true }),
  })
  assert.deepEqual(
    await strictHook.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: session,
      tool: "Bash",
      command: `rattorney task claim ${second.value.id} --session ${session}`,
    }),
    [],
    "store-only rattorney task CLI command passes primary-checkout and main-branch guards",
  )
})
