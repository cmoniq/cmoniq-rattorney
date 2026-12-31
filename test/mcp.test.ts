import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { createOpenCodeAdapter, readFocus, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { publishCatalog } from "./seed-focus-catalog.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { CouchDBStore, createSessionContractTool, handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, RATTORNEY_MCP_TOOLS, type RattorneyMcpDeps, RequestContractEngine, runRattorneyMcpServer, WorkEngine } from "../src/index.js"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// --- mcp.test.ts ---
{
const SESSION = "ses_mcp_test"

function makeDeps(store = new MemoryStore()): RattorneyMcpDeps {
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: SESSION,
    warn: () => {},
  }
}

async function request(
  deps: RattorneyMcpDeps,
  method: string,
  params?: Record<string, unknown>,
): Promise<JsonRpcResponse | null> {
  return handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }, deps)
}

async function callTool(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const res = await request(deps, "tools/call", { name, arguments: args })
  assert.ok(res, "the handler answered")
  return res
}

/** The text of the first content block of a tool result.
 * Proves TST-RAT-004 — the system requirements whose proof this suite carries.
 */
function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return first.text ?? ""
}

function toolPayload(res: JsonRpcResponse): unknown {
  return parseMarkedJson(toolText(res))
}

test("initialize and tools/list expose the request-contract tools and the work tools", async (t) => {
  const catalogDir = mkdtempSync(join(tmpdir(), "mcp-test-catalog-"))
  t.after(() => rmSync(catalogDir, { recursive: true, force: true }))
  const env = { ...publishCatalog(catalogDir, ["domain:general-development"]) }
  const deps: RattorneyMcpDeps = { ...makeDeps(), features: { worktrees: true }, env }

  const init = await request(deps, "initialize")
  assert.ok(init)
  assert.equal(init.jsonrpc, "2.0")
  const initResult = init.result as {
    protocolVersion: string
    capabilities: { tools: object }
    serverInfo: { name: string; version: string }
  }
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  assert.equal(initResult.protocolVersion, "2024-11-05")
  assert.ok(initResult.capabilities.tools)
  assert.equal(initResult.serverInfo.name, "rattorney")
  assert.equal(initResult.serverInfo.version, pkg.version)

  const list = await request(deps, "tools/list")
  assert.ok(list)
  const tools = (list.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      "add_memory",
      "add_request_hold",
      "claim_task",
      "clarify_request",
      "close_requests",
      "close_task",
      "create_session_worktree",
      "create_task",
      "focus_work",
      "get_incident",
      "get_memory",
      "get_request_thread",
      "get_task",
      "get_task_history",
      "lift_request_hold",
      "list_incidents",
      "list_memories",
      "list_open_requests",
      "list_ready_tasks",
      "list_session_requests",
      "list_tasks",
      "read_request",
      "release_task",
      "report_incident",
      "search_memories",
      "update_incident",
      "update_task",
      "validate_request",
    ],
  )
  assert.equal(tools.length, 28)
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", `${tool.name} carries an object schema`)
  }

  const readRequest = tools.find((t) => t.name === "read_request")
  assert.ok(readRequest)
  const properties = readRequest.inputSchema.properties as Record<string, Record<string, unknown>>
  const requests = properties.requests
  assert.match(String(requests.description), /never merge two tasks/)
  const items = requests.items as { properties: Record<string, unknown> }
  assert.ok(items.properties.title, "the request carries a title")
  assert.ok(properties.prompt, "the request can open a record from the prompt")
})

test("the tool list keeps the read-only hint on the read-only tool", () => {
  const listOpen = RATTORNEY_MCP_TOOLS.find((tool) => tool.name === "list_open_requests")
  assert.ok(listOpen)
  assert.equal(listOpen.annotations.readOnlyHint, true)

  const readRequest = RATTORNEY_MCP_TOOLS.find((tool) => tool.name === "read_request")
  assert.ok(readRequest)
  assert.equal(readRequest.annotations.readOnlyHint, false)

  // The work tools keep the same split. `get_task` counts as a write, because it reserves a free task.
  for (const name of ["list_tasks", "list_ready_tasks", "get_task_history", "list_incidents", "get_incident"]) {
    const tool = RATTORNEY_MCP_TOOLS.find((entry) => entry.name === name)
    assert.ok(tool, `${name} is registered`)
    assert.equal(tool.annotations.readOnlyHint, true, `${name} is a read tool`)
  }
  for (const name of ["create_task", "get_task", "claim_task", "release_task", "update_task", "close_task", "report_incident", "update_incident"]) {
    const tool = RATTORNEY_MCP_TOOLS.find((entry) => entry.name === name)
    assert.ok(tool, `${name} is registered`)
    assert.equal(tool.annotations.readOnlyHint, false, `${name} is a write tool`)
  }
})

test("the full lifecycle runs over JSON-RPC: reading, listing, validating, closing", async () => {
  const deps = makeDeps()

  const read = await callTool(deps, "read_request", {
    prompt: "Implement the phase 2 MCP server and register it.",
    requests: [
      {
        title: "Add the stdio MCP server",
        "requested-action": "Write src/adapters/mcp-server.ts",
        "expected-result": "The server answers tools/list with the request-contract and the work tools",
      },
      {
        title: "Register the server in Antigravity",
        "requested-action": "Add the rattorney entry to mcp_config.json",
        "expected-result": "Antigravity starts the server on demand",
      },
    ],
  })
  assert.equal(read.error, undefined)
  const readText = toolText(read)
  assert.match(readText, /The reading is on record/)
  // The marks name the origin of every request, so an id appears more than once in the text.
  const ids = [...new Set([...readText.matchAll(/\d{4}-\d{2}-\d{2}T[\d-]+Z_r\d+/g)].map((m) => m[0]))]
  assert.equal(ids.length, 2, "the split raised two requests")

  const open = await callTool(deps, "list_open_requests")
  const openPayload = toolPayload(open) as { open: Array<{ id: string; title?: string }> }
  assert.equal(openPayload.open.length, 2)
  assert.deepEqual(
    openPayload.open.map((entry) => entry.id).sort(),
    [...ids].sort(),
  )

  const validated = await callTool(deps, "validate_request", {
    request: ids[0],
    verdict: "completed",
    "expected-result": "The server answers tools/list with the request-contract and the work tools",
    evidence: "npm test: 16 tools listed",
  })
  assert.match(toolText(validated), /Validation recorded on/)

  const closed = await callTool(deps, "close_requests", {
    requestIds: [ids[1]],
    kind: "superseded",
    reason: "covered by the first request",
  })
  assert.match(toolText(closed), /1 request\(s\) concluded\./)
})

test("clarify_request records several blocking questions and moves the record to the question state", async () => {
  const deps = makeDeps()
  await callTool(deps, "read_request", {
    prompt: "Rename the module.",
    requests: [{ title: "Rename the module", "requested-action": "Rename it", "expected-result": "The new name is in use" }],
  })

  const clarified = await callTool(deps, "clarify_request", {
    questions: ["Which name do you want?", "Is the old name kept as an alias?"],
  })
  assert.match(toolText(clarified), /2 clarification question\(s\) recorded/)

  const record = await deps.engine.currentRecord(SESSION)
  assert.ok(record)
  assert.equal(record.state, "question")
  assert.deepEqual(record.requests[0].awaiting, ["Which name do you want?", "Is the old name kept as an alias?"])
})

test("read_request accepts JSON-encoded arrays for requests and mood", async () => {
  const deps = makeDeps()

  const read = await callTool(deps, "read_request", {
    prompt: "Fix the parser.",
    mood: JSON.stringify([{ target: "the parser", sentiment: "impatient" }]),
    requests: JSON.stringify([
      {
        title: "Fix the parser",
        "requested-action": "Repair the tokenizer",
        "expected-result": "The tokenizer accepts the input",
      },
    ]),
  })
  assert.match(toolText(read), /The reading is on record/)

  const record = await deps.engine.currentRecord(SESSION)
  assert.ok(record)
  assert.equal(record.requests.length, 1)
  assert.equal(record.requests[0].reading?.title, "Fix the parser")
  assert.deepEqual(record.message?.mood, [{ target: "the parser", sentiment: "impatient" }])
})

test("an unreachable store fails open with a warning instead of breaking the handler", async () => {
  const store = new CouchDBStore({
    url: "http://127.0.0.1:1",
    requestsDb: "rattorney_requests",
    approvalsDb: "rattorney_approvals",
    timeoutMs: 500,
  })
  const warnings: string[] = []
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    defaultSession: SESSION,
    warn: (message) => warnings.push(message),
  }

  const res = await callTool(deps, "read_request", { prompt: "Anything at all" })
  assert.equal(res.error, undefined)
  assert.match(toolText(res), /^\[rattorney\] WARNING \(read_request, fail-open\): /)
  assert.equal(warnings.length, 1)
})

test("an unknown tool is refused with the JSON-RPC error code -32601", async () => {
  const deps = makeDeps()
  const res = await callTool(deps, "delete_everything", {})
  assert.equal(res.result, undefined)
  assert.equal(res.error?.code, -32601)
  assert.match(String(res.error?.message), /Unknown tool "delete_everything"/)
})

test("a notification is answered with nothing", async () => {
  const deps = makeDeps()
  const res = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    deps,
  )
  assert.equal(res, null)
})

test("the stdio server answers a tools/list frame with a single JSON-RPC response", async (t) => {
  const catalogDir = mkdtempSync(join(tmpdir(), "mcp-stdio-catalog-"))
  t.after(() => rmSync(catalogDir, { recursive: true, force: true }))
  const env = { ...publishCatalog(catalogDir, ["domain:general-development"]) }
  const deps: RattorneyMcpDeps = { ...makeDeps(), features: { worktrees: true }, env }
  const chunks: string[] = []
  const input = Readable.from([`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`])

  await runRattorneyMcpServer(deps, {
    input: input as unknown as NodeJS.ReadableStream,
    output: {
      write(chunk: string) {
        chunks.push(chunk)
        return true
      },
    } as unknown as NodeJS.WritableStream,
  })

  assert.equal(chunks.length, 1)
  const frame = parseMarkedJson(chunks[0])
  assert.equal(frame.jsonrpc, "2.0")
  assert.equal(frame.id, 1)
  assert.equal(frame.result.tools.length, 28)
})

test("tools/list marks only secondary tools deferred via _meta and omits schema aliases while handlers still accept them", async (t) => {
  const catalogDir = mkdtempSync(join(tmpdir(), "mcp-meta-catalog-"))
  t.after(() => rmSync(catalogDir, { recursive: true, force: true }))
  const env = { ...publishCatalog(catalogDir, ["domain:general-development"]) }
  const deps: RattorneyMcpDeps = { ...makeDeps(), features: { worktrees: true }, env }

  const list = await request(deps, "tools/list")
  assert.ok(list)
  const tools = (
    list.result as {
      tools: Array<{
        name: string
        inputSchema: { properties?: Record<string, unknown> }
        _meta?: Record<string, unknown>
      }>
    }
  ).tools

  const eager = tools
    .filter((tool) => tool._meta?.["anthropic/alwaysLoad"] !== false)
    .map((tool) => tool.name)
    .sort()
  assert.deepEqual(eager, [
    "focus_work",
    "get_memory",
    "read_request",
    "search_memories",
    "validate_request",
  ])

  const deferred = tools
    .filter((tool) => tool._meta?.["anthropic/alwaysLoad"] === false)
    .map((tool) => tool.name)
    .sort()
  assert.equal(deferred.length, 23)
  for (const deferredName of [
    "add_memory",
    "add_request_hold",
    "claim_task",
    "clarify_request",
    "close_requests",
    "close_task",
    "create_session_worktree",
    "create_task",
    "get_incident",
    "get_request_thread",
    "get_task",
    "get_task_history",
    "lift_request_hold",
    "list_incidents",
    "list_memories",
    "list_open_requests",
    "list_ready_tasks",
    "list_session_requests",
    "list_tasks",
    "release_task",
    "report_incident",
    "update_incident",
    "update_task",
  ]) {
    assert.ok(deferred.includes(deferredName), `${deferredName} should be deferred via _meta`)
  }

  const clarifySchema = tools.find((entry) => entry.name === "clarify_request")?.inputSchema.properties ?? {}
  assert.equal("questions" in clarifySchema, true)
  assert.equal("question" in clarifySchema, false)

  const closeSchema = tools.find((entry) => entry.name === "close_requests")?.inputSchema.properties ?? {}
  assert.equal("requestIds" in closeSchema, true)
  assert.equal("ids" in closeSchema, false)

  // Handlers keep accepting the legacy aliases (`question` and `ids`).
  await callTool(deps, "read_request", {
    prompt: "Check aliases.",
    requests: [{ title: "Check aliases", "requested-action": "Check it", "expected-result": "Verified" }],
  })
  const rec = await deps.engine.currentRecord(SESSION)
  assert.ok(rec && rec.requests.length === 1)
  const raisedId = rec.requests[0].id

  const clarified = await callTool(deps, "clarify_request", { question: "Keep legacy alias?" })
  assert.match(toolText(clarified), /1 clarification question\(s\) recorded/)

  const closed = await callTool(deps, "close_requests", { ids: [raisedId], kind: "superseded" })
  assert.match(toolText(closed), /1 request\(s\) concluded\./)
})
}

// --- mcp-focus-work.test.ts ---
{
const SESSION = "ses_focus_work_test"

/** The dependencies of the server - a memory store, never a socket. */
function makeDeps(): RattorneyMcpDeps {
  const store = new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: SESSION,
    warn: () => {},
  }
}

/** The state directory of the focus and its catalog - a folder of the test, never the state of the machine. */
function useTempCatalog(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "focus-work-"))
  const machine = publishCatalog(dir, ["domain:general-development"])
  const before = Object.keys(machine).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, machine)
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** The text of the first content block of a tool result. */
function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return first.text ?? ""
}

test("the server offers the tool that names the work of the session when a catalog exists", async (t) => {
  useTempCatalog(t)
  const deps = makeDeps()
  const list = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  assert.ok(list)
  const tools = (list.result as { tools: Array<{ name: string }> }).tools
  assert.ok(tools.some((tool) => tool.name === "focus_work"))
})

test("the tool sets the focus of the session", async (t) => {
  const dir = useTempCatalog(t)
  const deps = makeDeps()

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "focus_work", arguments: { session: SESSION, abilities: ["domain:general-development"] } },
    },
    deps,
  )
  assert.ok(res)
  assert.match(toolText(res), /domain:general-development/)
  const focus = readFocus(SESSION, { CMONIQ_WORK_FOCUS_STATE_DIR: dir })
  assert.deepEqual(focus?.abilities, ["domain:general-development"])
})

test("the tool refuses a name that the catalog does not hold", async (t) => {
  const dir = useTempCatalog(t)
  const deps = makeDeps()

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "focus_work", arguments: { session: SESSION, abilities: ["domain:made-up"] } },
    },
    deps,
  )
  assert.ok(res)
  assert.match(toolText(res), /do not exist/)
  const focus = readFocus(SESSION, { CMONIQ_WORK_FOCUS_STATE_DIR: dir })
  assert.equal(focus, undefined)
})
}

// --- mcp-session-resolution.test.ts ---
{
/**
 * The session of an OpenCode session, as the IDE sees it.
 *
 * The session id is known to the plugin that runs in the IDE, and the plugin records the
 * message of the developer in the store. The MCP server is another process: it learns the session of
 * the call from the workspace it runs in - the records of the checkout it works in.
 */
const OPENCODE_SESSION = "ses_opencode_1"

function makeMcpDeps(store: MemoryStore, repoRoot: string): RattorneyMcpDeps {
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_default",
    repoRoot,
    warn: () => {},
  }
}

async function callMcp(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

/** The reading of a message: the tool that records it. */
const READING = {
  facts: "the developer wants the notes.",
  requests: [{ title: "Notes", "requested-action": "write notes.md", "expected-result": "notes.md exists" }],
}

test("an MCP call of an OpenCode session lands in the record of that session", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-mcp-session-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // The hook of the contract runs in the plugin of the IDE: it records the message of
  // the developer in the workspace of the session.
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: tmp,
    publishContract: async () => {},
  })

  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: tmp },
  )
  await runHook({
    adapter,
    tools: [hook],
    payload: {
      kind: "prompt",
      payload: { sessionID: OPENCODE_SESSION, prompt: { text: "the developer wants the notes." } },
    },
  })

  // The MCP server runs in the workspace of the session and is asked for a reading
  // without a session: the call has to land in the session that is talking.
  const deps = makeMcpDeps(store, tmp)
  const text = await callMcp(deps, "read_request", { ...READING, prompt: "the developer wants the notes." })
  assert.match(text, /reading is on record/)

  const records = await engine.viewSession(OPENCODE_SESSION)
  assert.equal(records.length, 1)
  assert.equal(records[0].requests.length, 1)
  assert.equal(records[0].requests[0].reading?.["requested-action"], "write notes.md")

  const other = await engine.viewSession("ses_default")
  assert.equal(other.length, 0, "the reading did not land in the fallback session")
})

test("the session of the call wins over the workspace the server runs in", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-mcp-session-arg-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps = makeMcpDeps(store, tmp)

  await callMcp(deps, "read_request", { ...READING, session: "ses_named", prompt: "the developer wants the notes." })

  assert.equal((await engine.viewSession("ses_named")).length, 1)
  assert.equal((await engine.viewSession("ses_default")).length, 0)
})

test("the environment names the session when the call names none", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-mcp-session-env-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps = makeMcpDeps(store, tmp)

  const previous = process.env.RATTORNEY_SESSION_ID
  process.env.RATTORNEY_SESSION_ID = "ses_from_env"
  try {
    await callMcp(deps, "read_request", { ...READING, prompt: "the developer wants the notes." })
  } finally {
    if (previous === undefined) delete process.env.RATTORNEY_SESSION_ID
    else process.env.RATTORNEY_SESSION_ID = previous
  }

  assert.equal((await engine.viewSession("ses_from_env")).length, 1)
  assert.equal((await engine.viewSession("ses_default")).length, 0)
})

test("a Codex thread records its own reading even when another session wrote last", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-codex-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const deps = makeMcpDeps(new MemoryStore(), tmp)
  await deps.engine.recordPrompt({ session: "thread-a", prompt: "Write notes", repo: tmp })
  await deps.engine.recordPrompt({ session: "thread-b", prompt: "Other chat", repo: tmp })
  process.env.CODEX_THREAD_ID = "thread-a"
  try {
    await callMcp(deps, "read_request", READING)
    assert.equal((await deps.engine.viewSession("thread-a"))[0].requests.length, 1)
    assert.equal((await deps.engine.viewSession("thread-b"))[0].requests.length, 0)
    await callMcp(deps, "read_request", { ...READING, session: "thread-b" })
    assert.equal((await deps.engine.viewSession("thread-b"))[0].requests.length, 1)
  } finally {
    delete process.env.CODEX_THREAD_ID
  }
})

test("a shared MCP server requires a session for request writes before selecting a checkout", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-shared-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const deps = { ...makeMcpDeps(new MemoryStore(), tmp), requireSession: true }
  await deps.engine.recordPrompt({ session: "other", prompt: "Other chat", repo: tmp })
  const list = await handleRattorneyMcpRequest({ id: 1, method: "tools/list" }, deps)
  const { tools } = list?.result as { tools: { name: string; inputSchema: { required: string[] } }[] }
  for (const name of ["read_request", "clarify_request", "validate_request", "close_requests"]) {
    const reply = await handleRattorneyMcpRequest({
      id: 2, method: "tools/call", params: { name, arguments: { ...READING, session: " " } },
    }, deps)
    assert.equal(reply?.error?.code, -32602)
    assert.ok(tools.find(tool => tool.name === name)?.inputSchema.required.includes("session"))
  }
  assert.equal((await deps.engine.viewSession("other"))[0].requests.length, 0)
  assert.match(await callMcp(deps, "read_request", { ...READING, session: "other" }), /reading is on record/)
})

test("rattorney mcp honors --require-session as its first argument over stdio", () => {
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))
  const input = JSON.stringify({ id: 1, method: "tools/call", params: { name: "read_request", arguments: READING } })
  const output = execFileSync(process.execPath, [cli, "mcp", "--require-session"], {
    env: { ...process.env, RATTORNEY_STORE: "memory" }, input: input + "\n", encoding: "utf8",
  })
  assert.equal(JSON.parse(output).error?.code, -32602)
})

test("a shared MCP server requires a session for the reads of a session too", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-shared-read-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const deps = { ...makeMcpDeps(new MemoryStore(), tmp), requireSession: true }
  await deps.engine.recordPrompt({ session: "other", prompt: "Other chat", repo: tmp })

  // A read without a session falls back to the chat that wrote last - another one.
  for (const name of ["list_session_requests", "list_open_requests"]) {
    const reply = await handleRattorneyMcpRequest({
      id: 2, method: "tools/call", params: { name, arguments: { session: " " } },
    }, deps)
    assert.equal(reply?.error?.code, -32602, name)
  }

  const list = await handleRattorneyMcpRequest({ id: 3, method: "tools/list" }, deps)
  const { tools } = list?.result as { tools: { name: string; inputSchema: { required: string[] } }[] }
  for (const name of ["list_session_requests", "list_open_requests"]) {
    assert.ok(tools.find(tool => tool.name === name)?.inputSchema.required.includes("session"), name)
  }

  // The read with a session stays with that session.
  assert.match(await callMcp(deps, "list_session_requests", { session: "other" }), /Other chat/)
})

/** Run a git command in a directory. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

test("the approval of a moved session binds to the checkout that holds its branch", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-moved-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo)
  git(repo, ["init", "-b", "main"])
  git(repo, ["config", "user.name", "Test User"])
  git(repo, ["config", "user.email", "test@localhost"])
  // The global core.hooksPath would refuse the commits of the scratch repo.
  git(repo, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "# initial\n", "utf8")
  git(repo, ["add", "README.md"])
  git(repo, ["commit", "-m", "initial"])

  const session = "ses_moved"
  // The worktree the session left behind when it moved to another checkout.
  const oldWorktree = join(root, "repo.a-old")
  git(repo, ["worktree", "add", "-b", "old/branch", oldWorktree])
  // The checkout the session works in now.
  const currentWorktree = join(root, "repo.moved")
  git(repo, ["worktree", "add", "-b", "session/moved", currentWorktree])
  for (const worktree of [oldWorktree, currentWorktree]) {
    const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]).trim()
    writeFileSync(join(gitDir, "rattorney-session"), `${session}\n`, "utf8")
  }
  // The work of the session lies in the checkout it works in now.
  writeFileSync(join(currentWorktree, "notes.md"), "the work of the session\n", "utf8")

  const deps = { ...makeMcpDeps(new MemoryStore(), repo), requireSession: true }
  await deps.engine.recordPrompt({ session, prompt: "the developer wants the notes.", repo })
  await deps.engine.recordWrittenPaths(session, ["notes.md"])
  await callMcp(deps, "read_request", { ...READING, session, prompt: "the developer wants the notes." })
  const requestId = (await deps.engine.viewSession(session))[0].requests[0].id

  const text = await callMcp(deps, "validate_request", {
    session, request: requestId, verdict: "completed",
    "expected-result": "notes.md exists", evidence: "the file is there",
  })
  assert.match(text, /Commit approval bound/)

  const validation = (await deps.engine.viewSession(session))[0].requests[0].validation
  assert.deepEqual(validation?.validatedPaths, ["notes.md"])
})
}

test("the request tools say that a question stops the whole message, where the agent decides to ask", async () => {
  const store = new MemoryStore()
  const deps: RattorneyMcpDeps = { engine: new RequestContractEngine(store), store, work: new WorkEngine(store), defaultSession: "ses-tools" }
  const answer = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  const { tools } = answer?.result as { tools: { name: string; description: string; inputSchema: any }[] }
  const toolOf = (name: string) => tools.find((tool) => tool.name === name)!
  const { ambiguity } = toolOf("read_request").inputSchema.properties.requests.items.properties
  for (const text of [toolOf("clarify_request").description, ambiguity.description as string]) {
    assert.match(text, /stops all changes of the message/i)
    assert.match(text, /independent work/)
  }
})
