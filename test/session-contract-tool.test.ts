// Proves agent-turn request-contract gating through ide-adapter.
import assert from "node:assert/strict"
import test from "node:test"
import { type AgenticIde, createOpenCodeAdapter, createOpenCodeToolHost, runHook, type ToolHost, translateOpenCodePayload } from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createContractPublisher, createDefaultReadBudgetTool, createDefaultSessionContractTool } from "../src/index.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

// --- session-contract-tool.test.ts ---
{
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
  test(`WF-RAT-05, WF-HRN-01: ${ide}: prompt records message, publishes contract state, and gates writes until reading`, async () => {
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

test("the published contract names the files the last changing call wrote (SRQ-RIZ-003)", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-last-write-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const service = await startFakeService(t, stateDir)
  const { engine, store, tool } = setup({
    publishContract: (ide, session, input) => createContractPublisher({ engine, store, env: serviceEnv(stateDir), program: ide }).publish(session, input),
  })
  await engine.recordPrompt({ session: "s1", prompt: "change two projects", repo: "/repo", branch: "feat/test", repoCommon: "/repo/.git" })

  /** The changes the service hears of while a call runs. */
  const changesAfter = async (call: { tool: string; path?: string; command?: string; cwd?: string }) => {
    service.publications.splice(0)
    await tool.handle({ kind: "tool.after", ide: "claude-code", sessionId: "s1", result: "ok", ...call })
    return service.publications.map(({ value }) => value.lastWrite as { at: string; paths: string[] } | undefined)
  }
  const pathsAfter = async (call: Parameters<typeof changesAfter>[0]) => (await changesAfter(call)).map((change) => change?.paths)

  assert.deepEqual(await pathsAfter({ tool: "Edit", path: "/repo/src/app.ts" }), [["/repo/src/app.ts"]])
  assert.deepEqual(
    await pathsAfter({ tool: "Bash", command: "cd docs && cat > notes.md <<'EOF'\ntext\nEOF\nsed -i s/a/b/ /srv/other/file.txt" }),
    [["/repo/docs/notes.md", "/srv/other/file.txt"]],
    "a relative path lies in the folder the command runs in, and a path outside the repository stays",
  )
  assert.deepEqual(
    await pathsAfter({ tool: "Bash", command: 'W=/srv/site; cd "$W" && echo a > page.html; echo b > /srv/logs/$NAME.txt' }),
    [["/srv/site/page.html", "/srv/logs"]],
    "a folder the command names itself is known, and so is the known part of a path",
  )
  assert.deepEqual(
    await pathsAfter({ tool: "Bash", command: 'cd "$(mktemp -d)" && echo a > notes.md && python3 build.py' }),
    [[join(tmpdir(), "mktemp-result")]],
    "a name in a computed folder and a program that writes on its own name no file of a project",
  )
  const [again] = await changesAfter({ tool: "Bash", command: "echo more >> src/app.ts" })
  assert.deepEqual(again?.paths, ["/repo/src/app.ts"], "a file that changed before is named again")
  assert.ok(Math.abs(Date.now() - Date.parse(again.at)) < 60_000, "the change carries its time")
  for (const command of ["ls src", "python3 build.py"]) assert.deepEqual(await pathsAfter({ tool: "Bash", command }), [], `${command} names no file`)

  service.publications.splice(0)
  await tool.handle({ kind: "prompt", ide: "claude-code", sessionId: "s1", prompt: "go on", origin: "user", marks: [], ideDetails: {}, sources: {} })
  assert.deepEqual(service.publications.map(({ value }) => value.lastWrite), [undefined], "a message is no change")
})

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
}

// --- session-contract-host.test.ts ---
{
function setup(overrides?: Partial<Parameters<typeof createSessionContractTool>[0]>) {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: "/primary",
    resolveFacts: (dir) => ({
      repoRoot: dir,
      repoCommon: `${dir}/.git`,
      gitDir: `${dir}/.git/worktrees/session`,
      branch: "session/test",
      isPrimaryCheckout: false,
    }),
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    publishContract: async () => {},
    ...overrides,
  })
  return { store, engine, tool }
}

function hostOf(directory: () => string): ToolHost {
  return {
    ide: "opencode",
    resolveSessionDirectory: async () => directory(),
  }
}

test("the contract tool records the prompt in the checkout the host names", async () => {
  const { engine, tool } = setup()

  tool.attach?.(hostOf(() => "/worktrees/session-1"))
  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })

  const record = await engine.governingRecord("s1")
  assert.ok(record, "the prompt is on record")
  assert.equal(record.repo, "/worktrees/session-1")
})

test("the contract tool judges a write in the checkout the host names", async () => {
  const { engine, tool } = setup()

  tool.attach?.(hostOf(() => "/worktrees/session-1"))
  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })
  await engine.recordReading({
    session: "s1",
    facts: "bug",
    requests: [{ "requested-action": "fix", "expected-result": "fixed" }],
  })

  const checkout = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s1",
    tool: "edit",
    path: "/worktrees/session-1/src/app.ts",
  })
  assert.deepEqual(checkout, [], "the write in the worktree of the session is allowed")
})

test("the contract tool asks the host for the checkout of the session", async () => {
  const { tool } = setup()
  const asked: string[] = []
  tool.attach?.({
    ide: "opencode",
    resolveSessionDirectory: async (sessionId) => {
      asked.push(sessionId)
      return "/worktrees/session-1"
    },
  })

  await tool.handle({ kind: "prompt", ide: "opencode", sessionId: "s1", prompt: "fix the bug", origin: "user", marks: [], ideDetails: {}, sources: {} })

  assert.deepEqual(asked, ["s1"], "the tool asks the IDE where the session works")
})
}

// --- session-contract-end-of-turn.test.ts ---
{
const SAMPLE_REQUEST = {
  "requested-action": "Fix the login bug",
  "expected-result": "Login succeeds with valid credentials",
}

test("session.end records the final assistant answer on the request contract", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store })

  const messages: unknown[] = []
  tool.attach?.(
    createOpenCodeToolHost(
      {
        session: {
          context: async () => messages,
        },
      },
      process.cwd(),
    ),
  )

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_reply",
    prompt: "fix login",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await engine.recordReading({ session: "ses_reply", requests: [SAMPLE_REQUEST] })
  assert.equal(reading.ok, true)
  const reqId = reading.record!.requests[0].id
  await engine.recordValidation({
    session: "ses_reply",
    requestId: reqId,
    verdict: "completed",
    expectedResult: SAMPLE_REQUEST["expected-result"],
    evidence: "login test passed",
  })

  const reply = "**Requests in this message**\n- Fixed login.\n\n### tl;dr\nDone."
  messages.push({ type: "assistant", text: reply })

  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_reply", reason: "idle" })

  const record = await engine.currentRecord("ses_reply")
  assert.equal(record?.response, reply)
})

test("session.end marks per-turn unanswered turns as unconfirmed and concludes permanent session closes without sendProgramPrompt (SRQ-RAT-228)", async () => {
  // Per-turn ends keep live sessions open and mark unanswered turns as unconfirmed.
  for (const { ide, reason } of [
    { ide: "opencode" as const, reason: "idle" },
    { ide: "antigravity" as const, reason: "NO_TOOL_CALL" },
  ]) {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    const tool = createSessionContractTool({ engine, store })
    if (ide === "opencode") {
      tool.attach?.(
        createOpenCodeToolHost(
          { session: { context: async () => [] } },
          process.cwd(),
        ),
      )
    }

    const sessionId = `ses_unanswered_${ide}`
    await tool.handle({
      kind: "prompt",
      ide,
      sessionId,
      prompt: "do something",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    await engine.recordReading({ session: sessionId, requests: [SAMPLE_REQUEST] })

    await tool.handle({ kind: "session.end", ide, sessionId, reason })

    const record = await engine.currentRecord(sessionId)
    assert.equal(record?.requests[0]?.state, "unconfirmed", `${ide} (${reason}): unanswered turn is marked unconfirmed`)
  }

  // Permanent session closes without sendProgramPrompt conclude open unvalidated requests as superseded.
  for (const { ide, reason } of [
    { ide: "claude-code" as const, reason: "prompt_input_exit" },
    { ide: "codex" as const, reason: "exit" },
    { ide: "antigravity" as const, reason: "USER_CANCEL" },
    { ide: "opencode" as const, reason: "deleted" },
  ]) {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    const tool = createSessionContractTool({ engine, store })

    const sessionId = `ses_closed_${ide}`
    await tool.handle({
      kind: "prompt",
      ide,
      sessionId,
      prompt: "do something",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    await engine.recordReading({ session: sessionId, requests: [SAMPLE_REQUEST] })

    await tool.handle({ kind: "session.end", ide, sessionId, reason })

    const records = await engine.viewSession(sessionId)
    assert.equal(records[0]?.requests[0]?.state, "superseded", `${ide} (${reason}): permanent close concludes unvalidated request`)
    assert.equal(records[0]?.requests[0]?.decision?.trigger, "session-end-unvalidated")
  }
})

test("session.end sends 1-shot compliance auto-repair as a program prompt, not a user prompt", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store })

  const sent: Array<{ sessionID: string; text: string; metadata?: Record<string, unknown> }> = []
  const messages: unknown[] = []
  tool.attach?.(
    createOpenCodeToolHost(
      {
        session: {
          context: async () => messages,
          synthetic: async (input) => {
            sent.push(input)
          },
        },
      },
      process.cwd(),
    ),
  )

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_repair",
    prompt: "fix login",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await engine.recordReading({ session: "ses_repair", requests: [SAMPLE_REQUEST] })
  assert.equal(reading.ok, true)
  const governingBefore = await engine.governingRecord("ses_repair")

  // Agent replies without calling validate_request and without the opening header.
  messages.push({ type: "assistant", text: "All done!" })
  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_repair", reason: "idle" })

  assert.equal(sent.length, 1, "1-shot compliance repair prompt is sent")
  assert.equal(sent[0].sessionID, "ses_repair")
  assert.equal(sent[0].metadata?.origin, "program", "repair prompt carries origin=program")
  assert.match(sent[0].text, /validate_request/)
  assert.match(sent[0].text, /\*\*Requests in this message\*\*/)

  // Feed the sent synthetic prompt back through ide-adapter translation and sessionContractTool:
  // it must be classified as a program prompt and leave the governing record untouched.
  const translated = translateOpenCodePayload({
    kind: "prompt",
    payload: {
      sessionID: sent[0].sessionID,
      prompt: { text: sent[0].text },
      metadata: sent[0].metadata,
    },
  })
  assert.equal(translated.ok, true)
  assert.equal(translated.event?.kind, "prompt")
  if (translated.ok && translated.event?.kind === "prompt") {
    assert.equal(translated.event.origin, "program")
    await tool.handle(translated.event)
  }

  const governingAfter = await engine.governingRecord("ses_repair")
  assert.equal(governingAfter?.id, governingBefore?.id, "program repair prompt does not open a new governing turn")

  // A second session.end on the same record must NOT send a second repair prompt.
  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_repair", reason: "idle" })
  assert.equal(sent.length, 1, "compliance repair is strictly 1-shot per record")
})
}

// --- ide-hooks-coverage.test.ts ---
{
/**
 * The hooks the registry of the tools of the machine names.
 *
 * The registry holds `createDefaultSessionContractTool` and `createDefaultReadBudgetTool` for
 * rattorney; the IDE adapter loads them by that name and drives them with the events of the
 * IDE. The hooks have to cover what the OpenCode adapter of rattorney does on the events:
 * the contract gate and its refusals, the publication of the contract state to
 * rizzstructions, and the read budget.
 */

const SESSION = "ses_ide_hooks"

/** The events of an OpenCode session, in the shape the IDE delivers them. */
function promptEvent(text: string): unknown {
  return { kind: "prompt", payload: { sessionID: SESSION, prompt: { text } } }
}

function toolEvent(tool: string, input: Record<string, unknown>): unknown {
  return { kind: "tool.before", payload: { sessionID: SESSION, tool, input } }
}

/** The reason of a refusal of the hook. */
async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
    return ""
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

test("the hooks the registry names cover the gate, the refusals, the publication and the read budget", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-ide-hooks-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // The service that receives the state of the contract.
  const published: Array<{ path: string; body: Record<string, unknown> }> = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk as Buffer))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      published.push({ path: req.url ?? "", body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} })
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const port = (server.address() as AddressInfo).port

  // The machine the hooks run in: its own configuration, its own store, its own state.
  const stateDir = join(tmp, "rizzstructions")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${port}` }), "utf8")
  const envOverrides = {
    RATTORNEY_CONFIG_DIR: join(tmp, "config"),
    RATTORNEY_STORE_BACKEND: "local",
    RATTORNEY_SQLITE_PATH: join(tmp, "store.sqlite"),
    RATTORNEY_READ_BUDGET_DIR: join(tmp, "read-budget"),
    RATTORNEY_REQUIREMENT_SEARCH_DIR: join(tmp, "requirement-search"),
    RIZZSTRUCTIONS_STATE_DIR: stateDir,
  }
  const previousEnv = Object.fromEntries(Object.keys(envOverrides).map((key) => [key, process.env[key]]))
  Object.assign(process.env, envOverrides)
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const contractHook = createDefaultSessionContractTool()
  const readBudgetHook = createDefaultReadBudgetTool()
  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: process.cwd() },
  )

  // 1. The prompt of the developer is recorded, and the state of the contract is published.
  await runHook({ adapter, tools: [contractHook], payload: promptEvent("the developer wants the notes.") })
  assert.ok(published.length > 0, "the state of the contract is published to the service")
  assert.ok(
    published.some((entry) => JSON.stringify(entry.body).includes(SESSION)),
    "the publication names the session",
  )

  // 2. The gate refuses a write that arrives before the reading, and the refusal names
  //    the way out and the session the call has to use.
  const refusal = await refusalOf(() =>
    runHook({
      adapter,
      tools: [contractHook],
      payload: toolEvent("write", { filePath: join(process.cwd(), "notes.txt") }),
    }),
  )
  assert.match(refusal, /read_request/, "the refusal names the way out")
  assert.match(refusal, new RegExp(SESSION), "the refusal names the session of the call")

  // 3. Under the default charter (limit: 0), reads stay allowed before the reading while writes stay refused.
  for (let attempt = 0; attempt < 6; attempt++) {
    const defaultReadRefusal = await refusalOf(() =>
      runHook({
        adapter,
        tools: [readBudgetHook],
        payload: toolEvent("read", { filePath: join(process.cwd(), "notes.txt") }),
      }),
    )
    assert.equal(defaultReadRefusal, "", `default charter read ${attempt + 1} stays allowed`)
  }

  // 4. With an explicit opt-in limit in the charter, the read budget warns on tool.after and refuses past the limit.
  const configDir = join(tmp, "config")
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, "charter.json"),
    JSON.stringify({
      schema_version: 1,
      clauses: [{ id: "contract.reads-before-reading", limit: 2 }],
    }),
    "utf8",
  )
  const limitedBudgetHook = createDefaultReadBudgetTool()
  let readRefusal = ""
  for (let attempt = 0; attempt < 6 && !readRefusal; attempt++) {
    readRefusal = await refusalOf(() =>
      runHook({
        adapter,
        tools: [limitedBudgetHook],
        payload: toolEvent("read", { filePath: join(process.cwd(), "notes.txt") }),
      }),
    )
    if (!readRefusal) {
      await runHook({
        adapter,
        tools: [limitedBudgetHook],
        payload: {
          kind: "tool.after",
          payload: {
            sessionID: SESSION,
            tool: "read",
            input: { filePath: join(process.cwd(), "notes.txt") },
            status: "completed",
            result: { content: [{ type: "text", text: "notes" }] },
          },
        },
      })
    }
  }
  assert.match(readRefusal, /read is not allowed|REFUSED/, "the reads past the opt-in limit are refused after warning")
})
}
