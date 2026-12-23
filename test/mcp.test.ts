import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"
import { parseMarkedJson } from "./work-cli-helpers.js"
import {
  CouchDBStore,
  handleRattorneyMcpRequest,
  MemoryStore,
  RATTORNEY_MCP_TOOLS,
  RequestContractEngine,
  runRattorneyMcpServer,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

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
  const env = { CMONIQ_WORK_FOCUS_STATE_DIR: catalogDir }
  writeAbilityCatalog(["domain:general-development"], env)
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
  assert.equal(tools.length, 26)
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

  // The work tools keep the same split: the listings read, the writes do not.
  for (const name of ["list_tasks", "list_ready_tasks", "get_task", "get_task_history", "list_incidents", "get_incident"]) {
    const tool = RATTORNEY_MCP_TOOLS.find((entry) => entry.name === name)
    assert.ok(tool, `${name} is registered`)
    assert.equal(tool.annotations.readOnlyHint, true, `${name} is a read tool`)
  }
  for (const name of ["create_task", "claim_task", "release_task", "update_task", "close_task", "report_incident", "update_incident"]) {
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
  const env = { CMONIQ_WORK_FOCUS_STATE_DIR: catalogDir }
  writeAbilityCatalog(["domain:general-development"], env)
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
  assert.equal(frame.result.tools.length, 26)
})

test("tools/list marks only secondary tools deferred via _meta and omits schema aliases while handlers still accept them", async (t) => {
  const catalogDir = mkdtempSync(join(tmpdir(), "mcp-meta-catalog-"))
  t.after(() => rmSync(catalogDir, { recursive: true, force: true }))
  const env = { CMONIQ_WORK_FOCUS_STATE_DIR: catalogDir }
  writeAbilityCatalog(["domain:general-development"], env)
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
  assert.equal(deferred.length, 21)
  for (const deferredName of [
    "add_memory",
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
