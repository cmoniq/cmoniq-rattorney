/**
 * Tests for the IDE-agnostic rattorney session contract tool (SRQ-RAT-002, 017, 072, 075, 139).
 */

import assert from "node:assert/strict"
import test from "node:test"
import type { AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { activeCheckoutDir } from "../src/store/offline/checkout-context.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"

function setup(overrides?: Partial<Parameters<typeof createSessionContractTool>[0]>) {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const published: Array<{ ide: AgenticIde; sessionId: string }> = []
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/repo",
    resolveFacts: () => ({
      repoRoot: "/repo",
      repoCommon: "/repo/.git",
      gitDir: "/repo/.git/worktrees/feat",
      branch: "feat/test",
      isPrimaryCheckout: false,
    }),
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    publishContract: async (ide, sessionId) => {
      published.push({ ide, sessionId })
    },
    ...overrides,
  })
  return { store, engine, tool, published }
}

for (const ide of ["opencode", "claude-code", "antigravity"] as const) {
  test(`${ide}: prompt records message, publishes contract state, and gates writes until reading`, async () => {
    const { engine, tool, published } = setup()

    await tool.handle({ kind: "session.start", ide, sessionId: "s1", cwd: "/repo" })
    await tool.handle({ kind: "prompt", ide, sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })

    const latest = await engine.governingRecord("s1")
    assert.ok(latest)
    assert.equal(latest.state, "reading")
    assert.deepEqual(published, [{ ide, sessionId: "s1" }])

    // Write before reading -> refused.
    const blocked = await tool.handle({
      kind: "tool.before",
      ide,
      sessionId: "s1",
      tool: "edit",
      path: "/repo/src/app.ts",
    })
    assert.equal(blocked.length, 1)
    assert.equal(blocked[0]?.kind, "refuse")

    // Record reading -> write allowed and tool.after records written path + republishes.
    await engine.recordReading({
      session: "s1",
      facts: "bug",
      requests: [{ "requested-action": "fix", "expected-result": "fixed" }],
    })
    const allowed = await tool.handle({
      kind: "tool.before",
      ide,
      sessionId: "s1",
      tool: "edit",
      path: "/repo/src/app.ts",
    })
    assert.deepEqual(allowed, [])

    await tool.handle({
      kind: "tool.after",
      ide,
      sessionId: "s1",
      tool: "edit",
      path: "/repo/src/app.ts",
      result: "ok",
    })
    const updated = await engine.governingRecord("s1")
    assert.deepEqual(updated?.paths, ["src/app.ts"])
    assert.equal(published.length, 2)
    assert.equal(published[1]?.ide, ide)
  })
}

test("enforces main-branch block guard and cross-session scope refusal (SRQ-RAT-072, SRQ-RAT-075)", async () => {
  const { engine, tool } = setup({
    resolveFacts: () => ({
      repoRoot: "/repo",
      repoCommon: "/repo/.git",
      gitDir: "/repo/.git",
      branch: "main",
      isPrimaryCheckout: true,
    }),
    guardMode: () => "block",
  })

  await engine.recordPrompt({ session: "s1", prompt: "edit main", repo: "/repo", branch: "main", repoCommon: "/repo/.git" })
  await engine.recordReading({
    session: "s1",
    facts: "edit",
    requests: [{ "requested-action": "edit", "expected-result": "done" }],
  })

  const refused = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "s1",
    tool: "edit",
    path: "/repo/src/a.ts",
  })
  assert.equal(refused[0]?.kind, "refuse")
})

test("fails open on store outage without blocking writes (SRQ-RAT-017)", async () => {
  const { engine, store, tool } = setup()
  engine.checkGate = async () => {
    throw new Error("store unreachable")
  }
  const actions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s1",
    tool: "edit",
    path: "/repo/src/a.ts",
  })
  assert.deepEqual(actions, [])
  assert.ok(store)
})

test("binds runInCheckout to event.cwd for prompt, tool.before, and tool.after (t-694ec2)", async () => {
  const observed: Array<{ op: string; dir: string | undefined }> = []
  const { engine, tool } = setup({ defaultCwd: "/plugin-dir" })
  const origRecordPrompt = engine.recordPrompt.bind(engine)
  engine.recordPrompt = async (params) => {
    observed.push({ op: "prompt", dir: activeCheckoutDir() })
    return origRecordPrompt(params)
  }
  const origCheckGate = engine.checkGate.bind(engine)
  engine.checkGate = async (params) => {
    observed.push({ op: "tool.before", dir: activeCheckoutDir() })
    return origCheckGate(params)
  }
  const origRecordWrittenPaths = engine.recordWrittenPaths.bind(engine)
  engine.recordWrittenPaths = async (session, paths) => {
    observed.push({ op: "tool.after", dir: activeCheckoutDir() })
    return origRecordWrittenPaths(session, paths)
  }

  await tool.handle({
    kind: "prompt",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
    ide: "antigravity",
    sessionId: "s-cwd",
    prompt: "fix hook cwd",
    cwd: "/workspace/repo",
  })
  await engine.recordReading({
    session: "s-cwd",
    facts: "cwd binding",
    requests: [{ "requested-action": "fix cwd", "expected-result": "bound to workspace" }],
  })
  await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "s-cwd",
    tool: "edit",
    path: "/workspace/repo/src/a.ts",
    cwd: "/workspace/repo",
  })
  await tool.handle({
    kind: "tool.after",
    ide: "antigravity",
    sessionId: "s-cwd",
    tool: "edit",
    path: "/workspace/repo/src/a.ts",
    result: "ok",
    cwd: "/workspace/repo",
  })

  assert.deepEqual(observed, [
    { op: "prompt", dir: "/workspace/repo" },
    { op: "tool.before", dir: "/workspace/repo" },
    { op: "tool.after", dir: "/workspace/repo" },
  ])
})

test("gates Antigravity run_command/write_file and Claude Code Edit/Bash, exempts MCP-prefixed attorney tools, and emits say warnings", async () => {
  const { engine, tool } = setup({
    resolveFacts: () => ({
      repoRoot: "/repo",
      repoCommon: "/repo/.git",
      gitDir: "/repo/.git",
      branch: "main",
      isPrimaryCheckout: true,
    }),
    guardMode: () => "warn",
    checkoutGuardMode: () => "off",
  })

  await tool.handle({ kind: "prompt", ide: "antigravity", sessionId: "ag-1", prompt: "edit file", cwd: "/repo", origin: "user", marks: [], ideDetails: {}, sources: {} })

  // MCP-namespaced attorney tools stay exempt before reading.
  assert.deepEqual(
    await tool.handle({ kind: "tool.before", ide: "antigravity", sessionId: "ag-1", tool: "mcp_rattorney_read_request" }),
    [],
  )
  assert.deepEqual(
    await tool.handle({ kind: "tool.before", ide: "claude-code", sessionId: "ag-1", tool: "mcp__rattorney__add_memory" }),
    [],
  )

  // Mutating Antigravity run_command is refused and names the session id for MCP/CLI calls.
  const agShellRefused = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ag-1",
    tool: "run_command",
    command: "rm /repo/a.txt",
    input: { CommandLine: "rm /repo/a.txt" },
    cwd: "/repo",
  })
  assert.equal(agShellRefused[0]?.kind, "refuse")
  assert.match(agShellRefused[0]?.kind === "refuse" ? agShellRefused[0].reason : "", /Session id for MCP\/CLI calls: ag-1/)

  // Claude Code PascalCase Edit and mutating Bash are refused before reading.
  const ccEditRefused = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ag-1",
    tool: "Edit",
    path: "/repo/src/a.ts",
  })
  assert.equal(ccEditRefused[0]?.kind, "refuse")
  const ccBashRefused = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ag-1",
    tool: "Bash",
    command: "rm /repo/a.txt",
  })
  assert.equal(ccBashRefused[0]?.kind, "refuse")

  // After recording the reading, main-branch warning emits `say` (carriable on tool.before) and Antigravity Path is tracked.
  await engine.recordReading({
    session: "ag-1",
    facts: "edit",
    requests: [{ "requested-action": "edit a.ts", "expected-result": "a.ts updated" }],
  })
  const warned = await tool.handle({
    kind: "tool.before",
    ide: "claude-code",
    sessionId: "ag-1",
    tool: "Edit",
    path: "/repo/src/a.ts",
  })
  assert.equal(warned.length, 1)
  assert.equal(warned[0]?.kind, "say")

  await tool.handle({
    kind: "tool.after",
    ide: "antigravity",
    sessionId: "ag-1",
    tool: "write_file",
    path: "/repo/src/b.ts",
    result: "ok",
    cwd: "/repo",
  })
  const updated = await engine.governingRecord("ag-1")
  assert.deepEqual(updated?.paths, ["src/b.ts"])
})

test("exempts rattorney request/memory MCP tools and gates mutating MCP tools before reading", async () => {
  // ide-adapter hands every MCP call over as mcp__<server>__<tool>, whatever the IDE.
  const { tool } = setup()
  await tool.handle({ kind: "prompt", ide: "antigravity", sessionId: "ag-mcp", prompt: "do work", cwd: "/repo", origin: "user", marks: [], ideDetails: {}, sources: {} })
  const mcpCall = (server: string, name: string, input: Record<string, unknown>) =>
    tool.handle({ kind: "tool.before", ide: "antigravity", sessionId: "ag-mcp", tool: `mcp__${server}__${name}`, input, cwd: "/repo" })

  for (const name of ["read_request", "validate_request", "list_open_requests", "add_memory"]) {
    assert.deepEqual(await mcpCall("rattorney", name, { session: "ag-mcp" }), [], `${name} should be exempt`)
  }
  assert.deepEqual(await mcpCall("reqcoon", "reqcoon_search", { query: "gate" }), [])
  assert.equal((await mcpCall("rattorney", "create_task", { title: "x" }))[0]?.kind, "refuse")
  assert.equal((await mcpCall("cloudflare", "delete_worker", { id: "w1" }))[0]?.kind, "refuse")
})
