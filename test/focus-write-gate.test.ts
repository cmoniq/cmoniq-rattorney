import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { describe, it } from "node:test"
import { createLogger, type LogEvent, type LogSink } from "@cmoniq/cmoniq-logging"
import { createClaudeCodeAdapter, readFocus, readShellText, runHook, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import { createReadBudgetTool, createSessionContractTool, evaluateFocusWriteGate, handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, RATTORNEY_MCP_SERVER, type RattorneyMcpDeps, RequestContractEngine, runPostCommitHook, runPreCommitHook, validateAndApproveRequest, WorkEngine } from "../src/index.js"
import { FOCUS_ADVISED, FOCUS_REFUSED } from "../src/logging/events.js"
import { closeLogger, setLogger } from "../src/logging/logger.js"
import { targetsPrimaryCheckout } from "../src/core/checkout-guard.js"
import { partsWithDirectory } from "../src/core/command-scope.js"
import { splitRequestChain } from "../src/core/request-chain.js"
import { commandChangesSomething, isRattorneySelfCommand } from "../src/core/write-detect-commands.js"
import { decideWriteGate } from "../src/core/write-gate.js"
import { git, makeSplitClient, portOf, scratchDir, scratchRepo, SESSION, startBoard } from "./offline-fixtures.js"
import { emptyFocusMachine, publishCatalog } from "./seed-focus-catalog.js"

// --- focus-write-gate.test.ts ---
{
function makeFocusEnv(t: test.TestContext, seedCatalog = true): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-focus-gate-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const machine = seedCatalog
    ? publishCatalog(
        dir,
        ["target:demo-workspace", "target:other-app", "domain:general-development", "domain:requirements-engineering", "skill:implement-features", "skill:req-house-style"],
        {
          "audit-srq": ["domain:requirements-engineering", "skill:req-house-style"],
          "batch-implement": ["domain:general-development", "skill:implement-features"],
        },
      )
    : emptyFocusMachine(dir)
  return { ...process.env, ...machine, RATTORNEY_CONTRACT_PUBLISH: "off" }
}

async function withCapturedFocusEvents(fn: (events: LogEvent[]) => Promise<void>): Promise<void> {
  const events: LogEvent[] = []
  const sink: LogSink = {
    name: "focus-gate-capture",
    minLevel: "DEBUG",
    write(event: LogEvent): void {
      events.push(event)
    },
  }
  setLogger(createLogger({ name: "rattorney", console: false, file: false, level: "DEBUG", sinks: [sink] }))
  try {
    await fn(events)
  } finally {
    closeLogger()
  }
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

test("SRQ-RAT-175: reads stay ungated, unfocused write allows with one-time advisory and FOCUS_ADVISED telemetry, focus_work auto-binds open requests", async (t) => {
  const session = "ses-focus-auto"
  const { env, engine, hook, mcpDeps, logs } = makeHarness(t, session)
  const budget = createReadBudgetTool({ engine, limit: 2 })

  await withCapturedFocusEvents(async (events) => {
    await engine.recordPrompt({ session, prompt: "Implement helper" })
    assert.deepEqual(
      await budget.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "mcp__rattorney__focus_work" }),
      [],
    )

    const readOut = await callMcp(mcpDeps, "read_request", {
      session,
      requests: [{ title: "Add helper", "requested-action": "Add helper function", "expected-result": "Helper exists" }],
    })
    assert.match(readOut, /Focus reminder: optional session focus is not set/)
    assert.match(readOut, /Focus profiles: audit-srq, batch-implement\./)
    assert.match(readOut, /Craft domains: domain:general-development/)

    assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "read_file", path: "src/app.ts" }), [])

    // First unfocused write is ALLOWED with a one-time advisory and structured FOCUS_ADVISED event (zero FOCUS_REFUSED).
    const advised = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/app.ts" })
    assert.equal(advised.length, 1)
    assert.equal(advised[0].kind, "say")
    if (advised[0].kind === "say") {
      assert.match(advised[0].text, /Focus advisory:/)
      assert.match(advised[0].text, /focus_work/)
      assert.match(advised[0].text, /audit-srq, batch-implement/)
      assert.match(advised[0].text, /none: true/)
    }
    assert.ok(logs.some((line) => line.includes("focus advisory") && line.includes("kind=missing")))
    const advisedEvts = events.filter((e) => e.event === FOCUS_ADVISED)
    assert.equal(advisedEvts.length, 1)
    assert.equal(advisedEvts[0]?.fields?.outcome, "allowed")
    assert.equal(advisedEvts[0]?.fields?.reason, "allowed_with_advisory")
    assert.equal(advisedEvts[0]?.fields?.kind, "missing")
    assert.equal(events.some((e) => e.event === FOCUS_REFUSED), false, "interactive unfocused write must not emit rattorney.focus.refused")

    // Repeat unfocused write in the same work boundary stays silent (deduplicated).
    assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/app.ts" }), [])
    assert.equal(events.filter((e) => e.event === FOCUS_ADVISED).length, 1)

    const commit = 'git commit -m "use \\`x\\`"'
    const allowedCommit = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "bash", command: commit })
    assert.equal(allowedCommit.some((a) => a.kind === "refuse"), false)

    const focusOut = await callMcp(mcpDeps, "focus_work", { session, profile: "batch-implement" }, 2)
    assert.match(focusOut, /domain:general-development/)
    assert.equal(readFocus(session, env)?.requests.length, 1)

    assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/app.ts" }), [])
  })
})

test("SRQ-RAT-175: read_request focus applies atomically, refuses invalid focus before saving, and advises on rollover", async (t) => {
  const session = "ses-reading-focus"
  const { env, engine, hook, mcpDeps } = makeHarness(t, session)
  await withCapturedFocusEvents(async (events) => {
    await engine.recordPrompt({ session, prompt: "Two tasks" })

    const badOut = await callMcp(mcpDeps, "read_request", {
      session,
      focus: { profile: "nonexistent" },
      requests: [{ title: "First", "requested-action": "Do first", "expected-result": "First done" }],
    })
    assert.match(badOut, /Unknown focus profile "nonexistent"/)
    assert.equal((await engine.governingRecord(session))?.requests.length, 0)
    assert.ok(events.some((e) => e.event === FOCUS_REFUSED && e.fields?.kind === "invalid-reading-focus"))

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

    // Narrow focus to r1 only, then validate r1 -> focus is stale for remaining open r2 (advisory, not refusal).
    writeFocus(session, { requests: [r1], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 }, env)
    await engine.recordValidation({ session, requestId: r1, verdict: "completed", evidence: "done" })

    const stale = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/b.ts" })
    assert.equal(stale.length, 1)
    assert.equal(stale[0].kind, "say")
    if (stale[0].kind === "say") assert.match(stale[0].text, /stale/)
    assert.ok(r2)
  })
})

test("SRQ-AIA-013 + Codex wiring: tools/list shows dynamic menu, hides focus without catalog, Codex includes focus_work", async (t) => {
  const { mcpDeps } = makeHarness(t, "ses-list", true)
  const listRes = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, mcpDeps)
  const tools = (listRes!.result as { tools: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  const focusTool = tools.find((item) => item.name === "focus_work")
  assert.ok(focusTool)
  assert.match(focusTool.description ?? "", /Focus profiles: audit-srq, batch-implement\./)
  assert.match(focusTool.description ?? "", /Craft domains: domain:general-development/)
  const readFocusProp = tools.find((item) => item.name === "read_request")?.inputSchema?.properties?.focus as { description?: string } | undefined
  assert.ok(readFocusProp)
  assert.match(readFocusProp.description ?? "", /target:<name>/)

  const emptyEnv = makeFocusEnv(t, false)
  const emptyList = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { ...mcpDeps, env: emptyEnv })
  const emptyTools = (emptyList!.result as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  assert.equal(emptyTools.some((item) => item.name === "focus_work"), false)
  assert.equal(emptyTools.find((item) => item.name === "read_request")?.inputSchema?.properties?.focus, undefined)
  assert.ok(RATTORNEY_MCP_SERVER.ideOverrides?.codex?.enabledTools?.includes("focus_work"))
})

test("cold-start deadlock regression: tools/list exposes focus_work when rizzstructions is configured before ability-catalog.json exists", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-cold-focus-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const cfgDir = join(scratch, ".config", "rizzstructions")
  const stateDir = join(scratch, "focus-state")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(join(cfgDir, "targets.json"), JSON.stringify({ targets: {} }), "utf8")

  const coldEnv: NodeJS.ProcessEnv = {
    HOME: scratch,
    XDG_CONFIG_HOME: join(scratch, ".config"),
    CMONIQ_WORK_FOCUS_STATE_DIR: stateDir,
  }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store), defaultSession: "ses-cold", env: coldEnv, warn: () => {} }

  const listRes = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  const tools = (listRes!.result as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  assert.equal(tools.some((item) => item.name === "focus_work"), true, "focus_work must be exposed on cold start when rizzstructions targets.json exists")
  assert.ok(tools.find((item) => item.name === "read_request")?.inputSchema?.properties?.focus, "read_request.focus must be exposed on cold start")
})

test("session-ID typo & guessed-slug guard: refuses phantom prompt session when workspace has an active waiting IDE session", async (t) => {
  const repoDir = mkdtempSync(join(tmpdir(), "rat-typo-repo-"))
  t.after(() => rmSync(repoDir, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const realSession = "2a4802dc-c128-4f4f-91d8-8086b53fd7b9"
  await engine.recordPrompt({ session: realSession, prompt: "Support cleanup functions for refs", repo: repoDir, ide: "claude-code" })

  const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store), repoRoot: repoDir, defaultSession: realSession, warn: () => {} }

  // 1. 4-char UUID typo without prompt -> hints exact active session and does NOT steer to prompt.
  const typoNoPrompt = await callMcp(deps, "read_request", {
    session: "2a4803fc-2c28-4d3f-91d8-8086b53fd7b9",
    requests: [{ title: "Cleanup refs", "requested-action": "Implement", "expected-result": "Passes" }],
  }, 1)
  assert.match(typoNoPrompt, new RegExp(realSession))
  assert.doesNotMatch(typoNoPrompt, /Call read_request again with "prompt"/)
  assert.equal((await store.listMessagesBySession("2a4803fc-2c28-4d3f-91d8-8086b53fd7b9")).length, 0)

  // 2. 1-char UUID drop WITH prompt -> refuses phantom session creation and names real session.
  const typoWithPrompt = await callMcp(deps, "read_request", {
    session: "2a4802dc-128-4f4f-91d8-8086b53fd7b9",
    prompt: "Support cleanup functions for refs",
    requests: [{ title: "Cleanup refs", "requested-action": "Implement", "expected-result": "Passes" }],
  }, 2)
  assert.match(typoWithPrompt, /REFUSED/i)
  assert.match(typoWithPrompt, new RegExp(realSession))
  assert.equal((await store.listMessagesBySession("2a4802dc-128-4f4f-91d8-8086b53fd7b9")).length, 0)

  // 3. Invented non-UUID slug WITH prompt -> refuses phantom session while real IDE UUID session awaits reading.
  const slugWithPrompt = await callMcp(deps, "read_request", {
    session: "preact-ref-cleanup",
    prompt: "Support cleanup functions for refs",
    requests: [{ title: "Cleanup refs", "requested-action": "Implement", "expected-result": "Passes" }],
  }, 3)
  assert.match(slugWithPrompt, /REFUSED/i)
  assert.match(slugWithPrompt, new RegExp(realSession))
  assert.equal((await store.listMessagesBySession("preact-ref-cleanup")).length, 0)
})

test("SRQ-RAT-175: scratch /tmp Bash writes and read-only linters pass silently while workspace writes emit one-time advisory", async (t) => {
  const session = "ses-scratch-tmp"
  const { env, cwd, store, engine, hook, mcpDeps } = makeHarness(t, session)
  await engine.recordPrompt({ session, prompt: "Audit candidate hunks" })
  await callMcp(mcpDeps, "read_request", {
    session,
    requests: [{ title: "Audit hunks", "requested-action": "Inspect repo", "expected-result": "Report written" }],
  })

  // Scratch /tmp snippet + read-only oxlint & biome check/format passes without refusal or advisory.
  const scratchLint = [
    "mkdir -p /tmp/rat-hk && cat > /tmp/rat-hk/snippet.js <<'EOF'",
    "export let x = 1;",
    "EOF",
    "npx oxlint /tmp/rat-hk/snippet.js -c oxlint.json; npx biome check /tmp/rat-hk/snippet.js; npx biome format /tmp/rat-hk/snippet.js",
  ].join("\n")
  assert.deepEqual(
    await hook.handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "Bash", command: scratchLint }),
    [],
  )

  // Mixed /tmp + workspace write, mutating biome --write, relative cwd write, and kill emit advisory (never hard-refuse).
  for (const advisedCmd of [
    "mkdir -p /tmp/rat-hk && touch src/file.js",
    "npx biome format --write /tmp/rat-hk/snippet.js",
    "echo hi > relative-in-cwd.txt",
    "kill 12345",
  ]) {
    const freshHook = createSessionContractTool({ engine, store, defaultCwd: cwd, focusEnv: env, guardMode: () => "off", checkoutGuardMode: () => "off" })
    const res = await freshHook.handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "Bash", command: advisedCmd })
    assert.equal(res[0]?.kind, "say", `expected focus advisory (not refusal) for: ${advisedCmd}`)
  }
})

test("SRQ-RAT-175: focus_work preserves active target:* from harness status and recorded focus, and advisory surfaces handbooks", async (t) => {
  const session = "ses-target-preserve"
  const dir = mkdtempSync(join(tmpdir(), "rattorney-target-preserve-"))
  const cwd = mkdtempSync(join(tmpdir(), "rattorney-target-cwd-"))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })
  const machine = publishCatalog(
    dir,
    ["target:preact", "target:babel", "domain:testing-and-reliability", "domain:general-development"],
    {},
  )
  const stateHome = join(dir, "xdg-state")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(join(stateHome, "opencode", "harness"), { recursive: true })
  writeFileSync(
    join(stateHome, "opencode", "harness", `${session}.json`),
    JSON.stringify({ target: { id: "preact", handbooks: ["preact"], derived: true }, prompts: [], updated: 1 }),
  )
  const env: NodeJS.ProcessEnv = { ...process.env, ...machine, XDG_STATE_HOME: stateHome, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const work = new WorkEngine(store, undefined, { env })
  const hook = createSessionContractTool({ engine, store, defaultCwd: cwd, focusEnv: env, guardMode: () => "off", checkoutGuardMode: () => "off" })
  const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: session, env, warn: () => {} }

  await engine.recordPrompt({ session, prompt: "Audit preact" })
  const readOut = await callMcp(mcpDeps, "read_request", {
    session,
    requests: [{ title: "Write report", "requested-action": "Write report", "expected-result": "Report exists" }],
  })
  assert.match(readOut, /Project handbooks: target:babel, target:preact\./)

  const advised = await hook.handle({ kind: "tool.before", ide: "claude-code", sessionId: session, tool: "Write", path: join(cwd, "audit-report.json") })
  assert.equal(advised[0]?.kind, "say")
  if (advised[0]?.kind === "say") {
    assert.match(advised[0].text, /Project handbooks: target:babel, target:preact\./)
    assert.match(advised[0].text, /abilities: \["target:\.\.\.", "domain:\.\.\."\]/)
    assert.doesNotMatch(advised[0].text, /profile: "<profile>"/, "omit profile hint when catalog defines no focus profiles")
  }

  // First focus_work naming only domain preserves active target:preact from harness status.
  const f1 = await callMcp(mcpDeps, "focus_work", { session, abilities: ["domain:testing-and-reliability"] }, 2)
  assert.match(f1, /target:preact/)
  assert.deepEqual(readFocus(session, env)?.abilities, ["target:preact", "domain:testing-and-reliability"])

  // Second focus_work changing domain preserves target:preact from recorded focus.
  const f2 = await callMcp(mcpDeps, "focus_work", { session, abilities: ["domain:general-development"] }, 3)
  assert.match(f2, /target:preact/)
  assert.deepEqual(readFocus(session, env)?.abilities, ["target:preact", "domain:general-development"])

  // Explicit replacement target switches cleanly to target:babel.
  const f3 = await callMcp(mcpDeps, "focus_work", { session, abilities: ["target:babel", "domain:general-development"] }, 4)
  assert.match(f3, /target:babel/)
  assert.deepEqual(readFocus(session, env)?.abilities, ["target:babel", "domain:general-development"])
})
}

// --- reading-guard-deadlock.test.ts ---
{
describe("reading/checkout guard deadlock regressions", () => {
  it("keeps 2>&1 intact in partsWithDirectory and exempts piped rattorney request reading from primary-checkout guard", () => {
    const cmd = 'rattorney request reading --session s1 --chat "no task - read-only" 2>&1 | tail -5'
    const read = readShellText(cmd)
    assert.ok(read)
    const parts = partsWithDirectory(read, "/repo")
    assert.equal(parts.length, 2)
    assert.match(parts[0].text, /2>&1$/)
    assert.equal(parts[1].text, "tail -5")

    const hits = targetsPrimaryCheckout({
      tool: "Bash",
      input: { command: cmd },
      cwd: "/repo",
      primaryRoot: "/repo",
      linkDirs: [],
      rawWrittenPaths: [],
    })
    assert.equal(hits, false)

    const gate = decideWriteGate({
      record: {
        id: "msg:1:s1",
        stamp: "2026-12-20T00-00-00-000Z",
        session: "s1",
        prompt: "check incident",
        requests: [],
      } as any,
      earlierRecords: [],
      tool: "Bash",
      input: { command: cmd },
      toolStyle: "tools",
    })
    assert.equal(gate.allowed, true)
  })

  it("allows leading env assignments before rattorney request reading", () => {
    const plain = 'RATTORNEY_GUARD_CHECKOUT=off rattorney request reading --session s1 --chat "no task - read-only"'
    assert.equal(isRattorneySelfCommand(plain), true)
    assert.equal(commandChangesSomething(plain), false)

    const piped = `${plain} 2>&1 | tail -5`
    const chain = splitRequestChain(piped)
    assert.ok(chain)
    assert.equal(chain.words[0], "rattorney")
    assert.equal(chain.words[1], "request")
    assert.equal(chain.words[2], "reading")
  })

  it("treats --help on rattorney subcommands as read-only", () => {
    assert.equal(commandChangesSomething("rattorney incident open --help 2>&1 | head -40"), false)
    assert.equal(commandChangesSomething("rattorney worktree --help"), false)
    assert.equal(commandChangesSomething("rattorney worktree create --help"), false)
    assert.equal(commandChangesSomething("rattorney incident open --title x"), true)
  })

  it("exempts ToolSearch from the read budget after the read limit is exhausted", async () => {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    await engine.recordPrompt({ session: "s-budget", prompt: "investigate" })
    const tool = createReadBudgetTool({ engine, limit: 1 })
    const adapter = createClaudeCodeAdapter()

    const firstRead = await runHook({
      adapter,
      tools: [tool],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "s-budget",
        tool_name: "Read",
        tool_input: { file_path: "/tmp/a.txt" },
      },
    })
    assert.equal(firstRead.answer, undefined)
    await runHook({
      adapter,
      tools: [tool],
      payload: {
        hook_event_name: "PostToolUse",
        session_id: "s-budget",
        tool_name: "Read",
        tool_input: { file_path: "/tmp/a.txt" },
        tool_response: { text: "ok" },
      },
    })

    const secondRead = await runHook({
      adapter,
      tools: [tool],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "s-budget",
        tool_name: "Read",
        tool_input: { file_path: "/tmp/b.txt" },
      },
    })
    assert.match(JSON.stringify(secondRead.answer), /"permissionDecision":"deny"/)

    const toolSearch = await runHook({
      adapter,
      tools: [tool],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "s-budget",
        tool_name: "ToolSearch",
        tool_input: { query: "read_request rattorney" },
      },
    })
    assert.equal(toolSearch.answer, undefined)
  })
})
}

// --- multi-request-write-gate.test.ts ---
{
/**
 * Proves t-4e07b4 (inc:2026-12-15-the-write-gate-refuses-every-change-after-the-first-validation-of-a-message):
 * on a multi-request message [r1, r2], validating and committing r1 leaves r2 open and keeps the
 * write gate open across engine, session-contract hook, and checkout transitions (including offline
 * worktree removal); and validating r2 without an explicit requestId binds the commit approval to r2.
 */
function addWorktree(t: { after: (fn: () => void) => void }, primary: string, branch: string): string {
  const wt = `${primary}-${branch}`
  git(primary, ["worktree", "add", "-b", branch, wt])
  t.after(() => rmSync(wt, { recursive: true, force: true }))
  return realpathSync(wt)
}

test("multi-request write gate stays open for r2 after r1 validates and commits across worktree and primary", async (t) => {
  const cacheDir = scratchDir(t)
  const primary = scratchRepo(t)
  const worktree = addWorktree(t, primary, "ses-multi-r1-r2")
  const board = new MemoryStore()
  const server = await startBoard(board)
  const port = portOf(server.url)
  const clock = { value: Date.now() }
  const store = makeSplitClient(server.url, cacheDir, clock)
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: worktree,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })

  // Record a multi-request prompt and reading [r1, r2] in the worktree (board offline, local SQLite active).
  await server.close()
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: SESSION,
    prompt: "1B, 2B",
    origin: "user",
    cwd: worktree,
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [
      { "requested-action": "deliver part 1", "expected-result": "part1.txt exists" },
      { "requested-action": "deliver part 2", "expected-result": "part2.txt exists" },
    ],
  })
  assert.equal(reading.ok, true, reading.message)
  const [r1, r2] = reading.raisedIds ?? []
  assert.ok(r1 && r2)

  // Complete, validate, and commit r1.
  const file1 = join(worktree, "part1.txt")
  writeFileSync(file1, "part 1\n", "utf8")
  await tool.handle({
    kind: "tool.after",
    ide: "opencode",
    sessionId: SESSION,
    tool: "write",
    path: file1,
    cwd: worktree,
    result: "",
  })
  git(worktree, ["add", "part1.txt"])
  const val1 = await validateAndApproveRequest(engine, store, {
    session: SESSION,
    requestId: r1,
    verdict: "completed",
    expectedResult: "part1.txt exists",
    evidence: "part1.txt written",
    repoRoot: worktree,
  })
  assert.equal(val1.ok, true, val1.message)
  assert.equal(val1.approved, true)

  const pre1 = await runPreCommitHook(store, engine, worktree, { RATTORNEY_SESSION_ID: SESSION })
  assert.equal(pre1.exitCode, 0, pre1.stderr)
  git(worktree, ["commit", "-m", "deliver part 1", "--", "part1.txt"])
  const post1 = await runPostCommitHook(store, engine, worktree)
  assert.equal(post1.exitCode, 0, post1.stderr)
  assert.equal(post1.conclusion?.requestId, r1)

  // r1 is accepted; r2 stays open; the message remains open in state "working".
  const openAfterR1 = await engine.currentRecord(SESSION)
  assert.equal(openAfterR1?.state, "working")
  assert.equal(openAfterR1?.requests.find((r) => r.id === r1)?.decision?.kind, "accepted")
  assert.equal(openAfterR1?.requests.find((r) => r.id === r2)?.state, "open")

  // Mutating tool calls (edit, write, bash) for r2 stay allowed in the worktree (offline) AND after
  // moving back to primary (even after worktree removal) AND once the remote server returns online.
  const mutatingCalls = [
    { tool: "edit", path: join(worktree, "part2.txt") },
    { tool: "write", path: join(worktree, "part2.txt") },
    { tool: "bash", command: "cp part1.txt part2.txt" },
  ]
  for (const call of mutatingCalls) {
    const actions = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: SESSION,
      cwd: worktree,
      ...call,
    })
    assert.equal(
      actions.some((a) => a.kind === "refuse"),
      false,
      `${call.tool} must stay allowed in worktree while r2 is open`,
    )
  }

  // Simulate landing r1 with worktree removal: primary checkout still sees the shared outbox record.
  git(primary, ["worktree", "remove", "--force", worktree])
  const back = await startBoard(board, port)
  t.after(() => back.close())
  clock.value += 60_000
  const primaryActions = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: SESSION,
    cwd: primary,
    tool: "edit",
    path: join(primary, "part2.txt"),
  })
  assert.equal(
    primaryActions.some((a) => a.kind === "refuse"),
    false,
    "mutating write in primary checkout stays allowed after r1 commits while r2 is open",
  )

  // Even after r2 is validated (judgement-needed -> message state "validated"), writes and open lookup stay active.
  const val2 = await engine.recordValidation({
    session: SESSION,
    requestId: r2,
    verdict: "judgement-needed",
    expectedResult: "part2.txt exists",
    evidence: "partial progress",
  })
  assert.equal(val2.ok, true)
  assert.equal(val2.record?.state, "validated")
  assert.equal((await engine.currentRecord(SESSION))?.state, "validated")
  const afterVal2 = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: SESSION,
    cwd: primary,
    tool: "edit",
    path: join(primary, "part2.txt"),
  })
  assert.equal(afterVal2.some((a) => a.kind === "refuse"), false)
})

test("validateAndApproveRequest without explicit requestId binds approval to the newly validated r2, not already-validated r1", async (t) => {
  const repo = scratchRepo(t)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: SESSION, prompt: "do r1 and r2", repo })
  const reading = await engine.recordReading({
    session: SESSION,
    requests: [
      { "requested-action": "create a.txt", "expected-result": "a.txt exists" },
      { "requested-action": "create b.txt", "expected-result": "b.txt exists" },
    ],
  })
  const [r1, r2] = reading.raisedIds ?? []
  assert.ok(r1 && r2)

  // Validate and commit r1 first.
  writeFileSync(join(repo, "a.txt"), "a\n", "utf8")
  git(repo, ["add", "a.txt"])
  const val1 = await validateAndApproveRequest(engine, store, {
    session: SESSION,
    verdict: "completed",
    expectedResult: "a.txt exists",
    evidence: "a.txt created",
    repoRoot: repo,
    paths: ["a.txt"],
  })
  assert.equal(val1.ok, true)
  assert.equal(val1.requestId, r1)
  assert.equal(val1.approved, true)
  assert.equal((await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })).exitCode, 0)
  git(repo, ["commit", "-m", "add a", "--", "a.txt"])
  assert.equal((await runPostCommitHook(store, engine, repo)).conclusion?.requestId, r1)

  // Now validate r2 WITHOUT passing requestId: approval and commit conclusion must target r2, not r1.
  writeFileSync(join(repo, "b.txt"), "b\n", "utf8")
  git(repo, ["add", "b.txt"])
  const val2 = await validateAndApproveRequest(engine, store, {
    session: SESSION,
    verdict: "completed",
    expectedResult: "b.txt exists",
    evidence: "b.txt created",
    repoRoot: repo,
    paths: ["b.txt"],
  })
  assert.equal(val2.ok, true, val2.message)
  assert.equal(val2.requestId, r2)
  assert.equal(val2.approved, true)
  assert.match(val2.approvalNote ?? "", new RegExp(r2))

  assert.equal((await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: SESSION })).exitCode, 0)
  git(repo, ["commit", "-m", "add b", "--", "b.txt"])
  const post2 = await runPostCommitHook(store, engine, repo)
  assert.equal(post2.exitCode, 0, post2.stderr)
  assert.equal(post2.conclusion?.requestId, r2)

  // Both r1 and r2 are now concluded as accepted.
  const [finalRecord] = await store.listMessagesBySession(SESSION)
  assert.equal(finalRecord?.state, "accepted")
  assert.equal(finalRecord?.requests.find((r) => r.id === r2)?.decision?.kind, "accepted")
})
}
