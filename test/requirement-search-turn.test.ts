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
  const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, publishContract: async () => {} })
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
    const hook = createSessionContractTool({ engine, store, defaultCwd: workspace, publishContract: async () => {} })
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
