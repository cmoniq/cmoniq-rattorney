import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAntigravityAdapter, createClaudeCodeAdapter, createCodexAdapter, createOpenCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool, handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, type RattorneyMcpDeps, RequestContractEngine, WorkEngine } from "../src/index.js"
import { pruneStaleRequirementSearches, recordRequirementSearch, requirementSearchesOfTurn } from "../src/adapters/requirement-turn.js"

// --- requirement-search-turn.test.ts ---
{
const SESSION = "ses_requirements"

function writeProjectManifest(workspace: string, id: string, prefix: string): void {
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", `${id}.json`),
    JSON.stringify({
      system: { id, prefix },
      coverage: { tracked_impl: ["src"] },
    }) + "\n",
    "utf8",
  )
}

async function recordReading(deps: RattorneyMcpDeps, args: Record<string, unknown>): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_request", arguments: args } },
    deps,
  )) as JsonRpcResponse
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

function reqcoonEnabledEnv(tmp: string): NodeJS.ProcessEnv {
  const file = join(tmp, "cmoniq-tools.json")
  writeFileSync(
    file,
    JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }),
    "utf8",
  )
  return { ...process.env, CMONIQ_TOOLS_FILE: file }
}

test("the tracked write of a workspace with requirements waits for the requirement lookup", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirement-search-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const workspace = join(tmp, "workspace")
  writeProjectManifest(workspace, "rattorney", "RAT")
  const stateDir = join(tmp, "requirement-search")
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = stateDir
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const focusEnv = reqcoonEnabledEnv(tmp)
  const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, focusEnv, publishContract: async () => {} })
  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: workspace },
  )

  await runHook({
    adapter,
    tools: [hook],
    payload: { kind: "prompt", payload: { sessionID: SESSION, prompt: { text: "Update notes.ts." } } },
  })

  const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store), defaultSession: SESSION, repoRoot: workspace, warn: () => {} }
  const accepted = await recordReading(deps, {
    requests: [{ title: "Notes", "requested-action": "update src/notes.ts", "expected-result": "src/notes.ts updated" }],
  })
  assert.match(accepted, /reading is on record/, "reading passes without requiring a pre-reading search")

  // Without a lookup, editing a tracked implementation file is refused.
  const denied = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: SESSION,
    tool: "edit_file",
    path: join(workspace, "src/notes.ts"),
  })
  assert.equal(denied[0]?.kind, "refuse")
  assert.match(denied[0]?.kind === "refuse" ? denied[0].reason : "", /reqcoon search --project rattorney/)

  // Running reqcoon_search records the lookup and unlocks the write.
  await runHook({
    adapter,
    tools: [hook],
    payload: {
      kind: "tool.before",
      payload: { sessionID: SESSION, tool: "reqcoon_search", input: { query: "notes" } },
    },
  })
  assert.ok(existsSync(stateDir), "the lookup is recorded in the state directory")

  const allowed = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: SESSION,
    tool: "edit_file",
    path: join(workspace, "src/notes.ts"),
  })
  assert.equal(allowed.length, 0, "tracked write passes after lookup")
})

const AG_LOOKUPS: ReadonlyArray<{ readonly name: string; readonly toolName: string; readonly args: Record<string, unknown> }> = [
  { name: "reqcoon_search", toolName: "reqcoon_search", args: { project: "rattorney", query: "batch" } },
  { name: "reqcoon_show", toolName: "reqcoon_show", args: { ids: ["SRQ-RAT-187"], project: "rattorney" } },
]

for (const lookup of AG_LOOKUPS) {
  test(`a ${lookup.name} call over MCP in Antigravity unlocks a tracked write`, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirement-ag-"))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const workspace = join(tmp, "workspace")
    writeProjectManifest(workspace, "rattorney", "RAT")
    const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
    t.after(() => {
      if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
      else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
    })

    const session = `ag-${lookup.name}`
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const focusEnv = reqcoonEnabledEnv(tmp)
    const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, focusEnv, publishContract: async () => {} })
    const adapter = createAntigravityAdapter()

    await runHook({
      adapter,
      tools: [hook],
      payload: { hookEventName: "PreInvocation", conversationId: session, invocationNum: 0, lastUserInput: "Update src/batch.ts.", cwd: workspace },
    })
    const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store), defaultSession: session, repoRoot: workspace, warn: () => {} }
    await recordReading(deps, {
      requests: [{ title: "Batch", "requested-action": "update src/batch.ts", "expected-result": "src/batch.ts updated" }],
    })

    const beforeLookup = await runHook({
      adapter,
      tools: [hook],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: session,
        cwd: workspace,
        toolCall: { id: "edit-1", name: "edit_file", args: { Path: join(workspace, "src/batch.ts") } },
      },
    })
    assert.equal((beforeLookup.answer as { decision?: string } | undefined)?.decision, "deny")

    await runHook({
      adapter,
      tools: [hook],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: session,
        cwd: workspace,
        toolCall: { id: "mcp-1", name: "call_mcp_tool", args: { ServerName: "reqcoon", ToolName: lookup.toolName, Arguments: lookup.args } },
      },
    })

    const afterLookup = await runHook({
      adapter,
      tools: [hook],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: session,
        cwd: workspace,
        toolCall: { id: "edit-2", name: "edit_file", args: { Path: join(workspace, "src/batch.ts") } },
      },
    })
    assert.notEqual((afterLookup.answer as { decision?: string } | undefined)?.decision, "deny")
  })
}

const HOOK_SEARCHES: ReadonlyArray<{ readonly name: string; readonly call: Record<string, unknown> }> = [
  { name: "over MCP", call: { tool_name: "mcp__reqcoon__reqcoon_search", tool_input: { project: "rattorney", query: "batch task" } } },
  { name: "over MCP with filters only", call: { tool_name: "mcp__reqcoon__reqcoon_search", tool_input: { project: "rattorney", path: "src/core/requirement-gate.ts" } } },
  { name: "with reqcoon_show over MCP", call: { tool_name: "mcp__reqcoon__reqcoon_show", tool_input: { ids: ["SRQ-RAT-187"] } } },
  { name: "on the command line", call: { tool_name: "Bash", tool_input: { command: "reqcoon search --project rattorney batch task" } } },
  { name: "on the command line with filters only", call: { tool_name: "Bash", tool_input: { command: "reqcoon search --project rattorney --kind SRQ" } } },
  { name: "with reqcoon show on the command line", call: { tool_name: "Bash", tool_input: { command: "reqcoon show SRQ-RAT-187 --chain --tests" } } },
]

const HOOK_IDES = [
  { name: "Claude Code", adapter: () => createClaudeCodeAdapter() },
  { name: "Codex", adapter: () => createCodexAdapter({}) },
]

for (const ide of HOOK_IDES) {
  for (const search of HOOK_SEARCHES) {
    test(`a requirement lookup ${search.name} in ${ide.name} unlocks a tracked write`, async (t) => {
      const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirement-search-cc-"))
      t.after(() => rmSync(tmp, { recursive: true, force: true }))

      const workspace = join(tmp, "workspace")
      writeProjectManifest(workspace, "rattorney", "RAT")
      const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
      process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
      t.after(() => {
        if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
        else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
      })

      const session = `cc-${ide.name}-${search.name}`
      const store = new MemoryStore()
      const engine = new RequestContractEngine(store)
      const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, publishContract: async () => {} })
      const adapter = ide.adapter()

      await runHook({
        adapter,
        tools: [hook],
        payload: { session_id: session, cwd: workspace, hook_event_name: "UserPromptSubmit", prompt: "Update src/batch.ts." },
      })
      const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store), defaultSession: session, repoRoot: workspace, warn: () => {} }
      await recordReading(deps, {
        session,
        requests: [{ title: "Batch", "requested-action": "update src/batch.ts", "expected-result": "src/batch.ts updated" }],
      })
      await runHook({
        adapter,
        tools: [hook],
        payload: { session_id: session, cwd: workspace, hook_event_name: "PreToolUse", ...search.call },
      })

      const editRes = await hook.handle({
        kind: "tool.before",
        ide: "claude-code",
        sessionId: session,
        tool: "Edit",
        path: join(workspace, "src/batch.ts"),
      })
      assert.equal(editRes.length, 0, "tracked write passes after lookup")
    })
  }
}
}

// --- requirement-search-record.test.ts ---
{
/**
 * TST-RAT-187: the searches of the turn hold the query and the number of matches of each search
 * as the agent ran it - the words it searched for, and the number reqcoon answered.
 *
 * The calls are the ones Claude Code hands its hooks: the MCP answer is a list of content
 * blocks, the command line answer is the output of Bash.
 */

const SESSION = "cc-search-record"

/** The answer of the MCP search of reqcoon: seven matches, two of them returned. */
const MCP_ANSWER = JSON.stringify({ readOnly: true, project: "rattorney", query: "batch task", total: 7, returned: 2, results: [{ id: "SRQ-RAT-144" }, { id: "SRQ-RAT-157" }] })

const MCP_SHOW_ANSWER = JSON.stringify({
  readOnly: true,
  ids: ["SRQ-RAT-187", "SRQ-RAT-188"],
  requirements: [{ id: "SRQ-RAT-187" }, { id: "SRQ-RAT-188" }],
  notFound: [],
})

const SEARCHES: ReadonlyArray<{
  readonly name: string
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly response: unknown
  readonly query: string
  readonly matches: number
}> = [
  {
    name: "an MCP search keeps the total of the matches reqcoon answered",
    tool: "mcp__reqcoon__reqcoon_search",
    input: { project: "rattorney", query: "batch task", limit: 2 },
    response: [{ type: "text", text: MCP_ANSWER }],
    query: "batch task",
    matches: 7,
  },
  {
    name: "a filter-only MCP search records its filters and match total",
    tool: "mcp__reqcoon__reqcoon_search",
    input: { project: "rattorney", path: "src/core/requirement-gate.ts" },
    response: [{ type: "text", text: MCP_ANSWER }],
    query: "project=rattorney path=src/core/requirement-gate.ts",
    matches: 7,
  },
  {
    name: "an MCP show records its requirement ids and count of returned requirements",
    tool: "mcp__reqcoon__reqcoon_show",
    input: { ids: ["SRQ-RAT-187", "SRQ-RAT-188"], project: "rattorney" },
    response: [{ type: "text", text: MCP_SHOW_ANSWER }],
    query: "show SRQ-RAT-187 SRQ-RAT-188",
    matches: 2,
  },
  {
    name: "a command line search keeps its query without the redirect and the pipe",
    tool: "Bash",
    input: { command: "reqcoon search --project rattorney batch task 2>&1 | head -20" },
    response: { stdout: 'Reqcoon search (project=rattorney, query="batch task") — 7/7 match(es)', stderr: "" },
    query: "batch task",
    matches: 7,
  },
  {
    name: "a command line search keeps a query in quotes",
    tool: "Bash",
    input: { command: 'timeout 60 reqcoon search --project rattorney "batch task" 2>&1 | head -20' },
    response: { stdout: 'Reqcoon search (project=rattorney, query="batch task") — 7/7 match(es)', stderr: "" },
    query: "batch task",
    matches: 7,
  },
  {
    name: "a command line show inside a substitution records its requirement ids",
    tool: "Bash",
    input: { command: 'text=$(reqcoon show SRQ-RAT-187 --project rattorney); echo "$text"' },
    response: { stdout: "SRQ-RAT-187", stderr: "" },
    query: "show SRQ-RAT-187",
    matches: 0,
  },
  {
    name: "a command line search keeps its query without a redirect into a file",
    tool: "Bash",
    input: { command: "reqcoon search --project rattorney batch task > /dev/null" },
    response: { stdout: "", stderr: "" },
    // The output went into the file: nothing to count, the count stays the one of the start.
    query: "batch task",
    matches: 0,
  },
  {
    name: "a filter-only command line search skips --root and records project and kind",
    tool: "Bash",
    input: { command: "reqcoon search --root /tmp/repo --project=rattorney --kind VIS --json" },
    response: { stdout: 'Reqcoon search (project=rattorney) — 3/3 match(es)', stderr: "" },
    query: "project=rattorney kind=VIS",
    matches: 3,
  },
  {
    name: "a command line show records its requirement ids and ignores show flags",
    tool: "Bash",
    input: { command: "cd /tmp/repo && reqcoon show SRQ-RAT-187 SRQ-RAT-188 --project rattorney --chain --tests --json" },
    response: { stdout: JSON.stringify({ items: [{ id: "SRQ-RAT-187" }, { id: "SRQ-RAT-188" }] }), stderr: "" },
    query: "show SRQ-RAT-187 SRQ-RAT-188",
    matches: 2,
  },
]

for (const [index, search] of SEARCHES.entries()) {
  test(`TST-RAT-187: ${search.name}`, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "rattorney-search-record-"))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const stateDir = join(tmp, "requirement-search")
    const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = stateDir
    t.after(() => {
      if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
      else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
    })

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const regFile = join(tmp, "cmoniq-tools.json")
    writeFileSync(regFile, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }), "utf8")
    const hook = createSessionContractTool({ engine, store, defaultCwd: tmp, focusEnv: { ...process.env, CMONIQ_TOOLS_FILE: regFile }, publishContract: async () => {} })
    const adapter = createClaudeCodeAdapter()
    // One session per case: the searches of a session stay in the memory of the process.
    const session = `${SESSION}-${index}`
    const call = { session_id: session, cwd: tmp, tool_name: search.tool, tool_input: search.input }

    await runHook({ adapter, tools: [hook], payload: { ...call, hook_event_name: "PreToolUse" } })
    await runHook({
      adapter,
      tools: [hook],
      payload: { ...call, hook_event_name: "PostToolUse", tool_response: search.response },
    })

    assert.deepEqual(requirementSearchesOfTurn(session, stateDir), [
      { query: search.query, matches: search.matches, projects: ["rattorney"] },
    ])
  })
}

test("TST-RAT-187: a non-reqcoon command mentioning reqcoon search is not recorded", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-search-ignore-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const stateDir = join(tmp, "requirement-search")
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = stateDir
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const hook = createSessionContractTool({ engine, store, defaultCwd: tmp, publishContract: async () => {} })
  const adapter = createClaudeCodeAdapter()
  const session = `${SESSION}-grep`

  await runHook({
    adapter,
    tools: [hook],
    payload: {
      session_id: session,
      cwd: tmp,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: 'grep -rn "reqcoon search" src/' },
    },
  })

  assert.deepEqual(requirementSearchesOfTurn(session, stateDir), [])
})

test("SRQ-REQ-081: requirement write gate obeys all three reqcoon registry states", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-srq-req-081-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const workspace = join(tmp, "workspace")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({ system: { id: "rattorney", prefix: "RAT" }, coverage: { tracked_impl: ["src"] } }) + "\n",
    "utf8",
  )
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const regFile = join(tmp, "cmoniq-tools.json")
  const env = { ...process.env, CMONIQ_TOOLS_FILE: regFile }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses-081", prompt: "edit src/app.ts", repo: workspace })
  await engine.recordReading({
    session: "ses-081",
    requests: [{ "requested-action": "edit src/app.ts", "expected-result": "src/app.ts edited" }],
  })
  const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, focusEnv: env, publishContract: async () => {} })

  // 1. Unregistered -> write passes without reqcoon lookup
  writeFileSync(regFile, JSON.stringify({ version: 1, tools: { rattorney: { package: "@cmoniq/cmoniq-rattorney" } } }))
  let res = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: "ses-081", tool: "edit_file", path: join(workspace, "src/app.ts") })
  assert.equal(res.length, 0, "unregistered reqcoon does not gate writes")

  // 2. Registered but disabled -> write passes without reqcoon lookup
  writeFileSync(regFile, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: false } } }))
  res = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: "ses-081", tool: "edit_file", path: join(workspace, "src/app.ts") })
  assert.equal(res.length, 0, "disabled reqcoon does not gate writes")

  // 3. Registered and enabled -> write requires reqcoon lookup
  writeFileSync(regFile, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }))
  res = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: "ses-081", tool: "edit_file", path: join(workspace, "src/app.ts") })
  assert.equal(res[0]?.kind, "refuse", "enabled reqcoon gates writes until searched")
})

test("pruneStaleRequirementSearches removes idle per-session files older than keepDays and spares recent ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-req-search-prune-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const oldFile = join(dir, "0123456789abcdef0123.json")
  writeFileSync(oldFile, JSON.stringify({ searches: [{ query: "stale" }] }), "utf8")
  const oldSec = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000
  utimesSync(oldFile, oldSec, oldSec)

  recordRequirementSearch("ses-fresh-prune", { query: "active", matches: 1 }, dir)
  const remaining = readdirSync(dir).filter((name) => name.endsWith(".json"))
  assert.equal(existsSync(oldFile), false, "idle stale requirement-search file is pruned on write")
  assert.equal(remaining.length, 1, "active session file is preserved")

  // Manual sweep with fresh throttle marker skips; with intervalMs=0 runs immediately.
  const secondOld = join(dir, "fedcba9876543210fedc.json")
  writeFileSync(secondOld, JSON.stringify({ searches: [] }), "utf8")
  utimesSync(secondOld, oldSec, oldSec)
  assert.equal(pruneStaleRequirementSearches(dir), 0, "throttled within 24h interval")
  assert.equal(pruneStaleRequirementSearches(dir, { intervalMs: 0 }), 1, "unthrottled sweep removes stale file")
  assert.equal(existsSync(secondOld), false)
})
}
