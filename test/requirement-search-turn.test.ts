import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAntigravityAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpenCodeAdapter,
  runHook,
} from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

const SESSION = "ses_requirements"

/**
 * The rule of Simon of 2026-11-27.
 *
 * In a workspace whose requirements are registered in Reqcoon, the agent looks at the
 * requirements before it says what it understands. The proof of that lives in the IDE that
 * runs the session, and the MCP server that serves the reading is another process: the proof
 * travels through the state directory.
 */
test("the reading of a workspace with requirements waits for the requirement search", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirement-search-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const workspace = join(tmp, "workspace")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(join(workspace, ".reqcoon", "projects", "rattorney.json"), "{}\n", "utf8")
  const stateDir = join(tmp, "requirement-search")
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = stateDir
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: workspace,
    publishContract: async () => {},
  })
  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: workspace },
  )

  // The message of Simon is recorded.
  await runHook({
    adapter,
    tools: [hook],
    payload: { kind: "prompt", payload: { sessionID: SESSION, prompt: { text: "Simon wants the notes." } } },
  })

  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: SESSION,
    repoRoot: workspace,
    warn: () => {},
  }
  const call = async (args: Record<string, unknown>): Promise<string> => {
    const res = (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_request", arguments: args } },
      deps,
    )) as JsonRpcResponse
    const result = res.result as { content?: Array<{ type: string; text?: string }> }
    return result.content?.[0]?.text ?? ""
  }

  // Without a requirement search in this turn, the reading is refused - and the refusal
  // names the way out.
  const refused = await call({
    facts: "Simon wants the notes.",
    requests: [{ title: "Notes", "requested-action": "write notes.md", "expected-result": "notes.md exists" }],
  })
  assert.match(refused, /no requirement search ran in this turn/)
  assert.match(refused, /reqcoon search/)

  // The IDE sees the search: the proof travels to the server that serves the reading.
  await runHook({
    adapter,
    tools: [hook],
    payload: {
      kind: "tool.before",
      payload: { sessionID: SESSION, tool: "reqcoon_search", input: { query: "notes" } },
    },
  })
  assert.ok(existsSync(stateDir), "the proof of the search is kept in the state directory")

  const accepted = await call({
    facts: "Simon wants the notes.",
    requests: [{ title: "Notes", "requested-action": "write notes.md", "expected-result": "notes.md exists" }],
  })
  assert.match(accepted, /reading is on record/)
})

/**
 * The deadlock of 2026-12-14: Antigravity wraps every MCP call in the one tool call_mcp_tool,
 * and the search of the MCP server of Reqcoon went unseen - the reading was refused although
 * the agent had searched twice.
 */
test("a requirement search over MCP in Antigravity lets the reading through", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirement-search-ag-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const workspace = join(tmp, "workspace")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(join(workspace, ".reqcoon", "projects", "taskybara.json"), "{}\n", "utf8")
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const session = "ag-requirements"
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, publishContract: async () => {} })
  const adapter = createAntigravityAdapter()

  await runHook({
    adapter,
    tools: [hook],
    payload: {
      hookEventName: "PreInvocation",
      conversationId: session,
      invocationNum: 0,
      lastUserInput: "Simon wants the next batch.",
      cwd: workspace,
    },
  })
  await runHook({
    adapter,
    tools: [hook],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: session,
      cwd: workspace,
      toolCall: {
        id: "mcp-search",
        name: "call_mcp_tool",
        args: { ServerName: "reqcoon", ToolName: "reqcoon_search", Arguments: { project: "taskybara", query: "batch" } },
      },
    },
  })

  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: session,
    repoRoot: workspace,
    warn: () => {},
  }
  const res = (await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          facts: "Simon wants the next batch.",
          requests: [{ title: "Batch", "requested-action": "launch the batch", "expected-result": "the batch runs" }],
        },
      },
    },
    deps,
  )) as JsonRpcResponse
  const text = (res.result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ""
  assert.match(text, /reading is on record/)
})

/**
 * The deadlock of 2026-12-21: Claude Code and Codex name an MCP call mcp__<server>__<tool> and
 * carry the query in `tool_input`. The searches of the turn hold the query of each search, and the
 * event of the call carried no arguments - the search over MCP went unseen, and a session that
 * had searched could not record its reading.
 */
const HOOK_SEARCHES: ReadonlyArray<{ readonly name: string; readonly call: Record<string, unknown> }> = [
  {
    name: "over MCP",
    call: { tool_name: "mcp__reqcoon__reqcoon_search", tool_input: { project: "rattorney", query: "batch task" } },
  },
  {
    name: "on the command line",
    call: { tool_name: "Bash", tool_input: { command: "reqcoon search --project rattorney batch task" } },
  },
]

/** The IDEs whose hooks name a call by its tool name and carry its arguments in `tool_input`. */
const HOOK_IDES = [
  { name: "Claude Code", adapter: () => createClaudeCodeAdapter() },
  { name: "Codex", adapter: () => createCodexAdapter({}) },
]

for (const ide of HOOK_IDES) {
  for (const search of HOOK_SEARCHES) {
    test(`a requirement search ${search.name} in ${ide.name} lets the reading through`, async (t) => {
      const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirement-search-cc-"))
      t.after(() => rmSync(tmp, { recursive: true, force: true }))

      const workspace = join(tmp, "workspace")
      mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
      writeFileSync(join(workspace, ".reqcoon", "projects", "rattorney.json"), "{}\n", "utf8")
      const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
      process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
      t.after(() => {
        if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
        else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
      })

      const session = "cc-requirements"
      const store = new MemoryStore()
      const engine = new RequestContractEngine(store)
      const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, publishContract: async () => {} })
      const adapter = ide.adapter()

      await runHook({
        adapter,
        tools: [hook],
        payload: { session_id: session, cwd: workspace, hook_event_name: "UserPromptSubmit", prompt: "Simon wants the next batch." },
      })
      await runHook({
        adapter,
        tools: [hook],
        payload: { session_id: session, cwd: workspace, hook_event_name: "PreToolUse", ...search.call },
      })

      const deps: RattorneyMcpDeps = {
        engine,
        store,
        work: new WorkEngine(store),
        defaultSession: session,
        repoRoot: workspace,
        warn: () => {},
      }
      const res = (await handleRattorneyMcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "read_request",
            arguments: {
              session,
              facts: "Simon wants the next batch.",
              requests: [{ title: "Batch", "requested-action": "launch the batch", "expected-result": "the batch runs" }],
            },
          },
        },
        deps,
      )) as JsonRpcResponse
      const text = (res.result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ""
      assert.match(text, /reading is on record/)
    })
  }
}
