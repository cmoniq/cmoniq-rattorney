/**
 * The read budget rides on the read result of the real OpenCode.
 *
 * The payloads are the ones recorded from OpenCode 2.5.1; they live in the package of the
 * interface, which owns the fixtures of every agentic IDE.
 */

import { strict as assert } from "node:assert"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createAntigravityAdapter, createClaudeCodeAdapter, createOpenCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import type { RequestContractEngine } from "../src/core/engine.js"
import type { MessageRecord } from "../src/core/model.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const SIBLING_FIXTURES = join(
  HERE,
  "..",
  "..",
  "..",
  "ide-adapter",
  "test",
  "payloads",
  "opencode",
  "2.5.1",
)

const EMBEDDED_PAYLOADS: Readonly<Record<string, unknown>> = {
  "read.json": {
    kind: "tool.before",
    payload: {
      tool: "read",
      info: { name: "read", options: { codemode: false }, id: "read" },
      codemode: false,
      sessionID: "ses_da335c8b4ffeyYABi21WK7NQl4",
      agent: "build",
      messageID: "msg_25cca3a3d0016EhL5Sf5c2jgxa",
      id: "call_94143a80ed4bfbc083810bf5",
      input: { path: "/tmp/opencode/oc-record/package.json" },
    },
  },
  "read-after.json": {
    kind: "tool.after",
    payload: {
      tool: "read",
      info: { name: "read", options: { codemode: false }, id: "read" },
      codemode: false,
      sessionID: "ses_da335c8b4ffeyYABi21WK7NQl4",
      agent: "build",
      messageID: "msg_25cca3a3d0016EhL5Sf5c2jgxa",
      id: "call_94143a80ed4bfbc083810bf5",
      input: { path: "/tmp/opencode/oc-record/package.json" },
      status: "completed",
      result: {
        output: { type: "text", offset: 1, content: "{\n  \"type\": \"module\"\n}\n" },
        content: [{ type: "text", text: "Read file /tmp/opencode/oc-record/package.json, lines 1-3\n1: {\n2:   \"type\": \"module\"\n3: }" }],
        metadata: { truncated: false },
      },
    },
  },
}

/** A recorded payload of OpenCode 2.5.1 (prefers sibling ide-adapter fixture, falls back when standalone). */
function payload(name: string): unknown {
  const path = join(SIBLING_FIXTURES, name)
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"))
  return structuredClone(EMBEDDED_PAYLOADS[name])
}

/** The record of a message whose reading is missing: the budget counts the reads. */
function recordWithoutReading(): MessageRecord {
  return {
    id: "msg-1",
    message: { chat: "" },
    requests: [{ id: "req-1" }],
  } as unknown as MessageRecord
}

/** The engine holds that record for every session. */
function engineWithMissingReading(): RequestContractEngine {
  return {
    governingRecord: async () => recordWithoutReading(),
  } as unknown as RequestContractEngine
}

test("the countdown rides on the result of the read that OpenCode recorded", async () => {
  const tool = createReadBudgetTool({ engine: engineWithMissingReading(), limit: 1 })
  const adapter = createOpenCodeAdapter({})

  await runHook({
    adapter,
    tools: [tool],
    payload: payload("read.json"),
  })
  const after = await runHook({
    adapter,
    tools: [tool],
    payload: payload("read-after.json"),
  })

  assert.ok(after.event, "the recorded payload of the read gives its event")
  assert.equal(after.event.kind, "tool.after")
  const result = (after.answer as { result?: { content?: unknown } }).result
  const text = JSON.stringify(result)
  assert.match(text, /rattorney: read 1 of 1 before the rattorney reading/)
})

test("a read past the limit is refused with the reason the agent reads", async () => {
  const tool = createReadBudgetTool({ engine: engineWithMissingReading(), limit: 1 })
  const adapter = createOpenCodeAdapter({})
  const before = payload("read.json")

  let refusal = ""
  try {
    // The first read is within the limit, the second one is past it.
    await runHook({ adapter, tools: [tool], payload: before })
    await runHook({ adapter, tools: [tool], payload: before })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  assert.match(refusal, /REFUSED: the read is not allowed/)
})

test("file-backed state persists read counts and countdown across separate subprocess hook instances", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-read-budget-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const engine = engineWithMissingReading()

  // Subprocess 1: PreToolUse read 1 in Claude Code -> allowed, persists used=1 and pending warning.
  const ccAdapter = createClaudeCodeAdapter()
  const before1 = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-sub-1",
      tool_name: "Read",
      tool_input: { file_path: "/repo/a.ts" },
    },
  })
  assert.equal(before1.answer, undefined)

  // Subprocess 2: PostToolUse read 1 in Claude Code -> picks up persisted pending countdown.
  const after1 = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PostToolUse",
      session_id: "cc-sub-1",
      tool_name: "Read",
      tool_input: { file_path: "/repo/a.ts" },
      tool_response: { text: "ok" },
    },
  })
  assert.match(JSON.stringify(after1.answer), /rattorney: read 1 of 1 before the rattorney reading/)

  // Subprocess 3: PreToolUse read 2 -> refused because persisted count exceeds limit=1.
  const before2 = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-sub-1",
      tool_name: "Read",
      tool_input: { file_path: "/repo/b.ts" },
    },
  })
  assert.match(JSON.stringify(before2.answer), /"permissionDecision":"deny"/)
  assert.match(JSON.stringify(before2.answer), /REFUSED: the read is not allowed/)

  // Antigravity subprocesses share the same persistence mechanism and refuse on read 2.
  const agAdapter = createAntigravityAdapter()
  const agReadPayload = {
    hookEventName: "PreToolUse",
    conversationId: "ag-sub-1",
    cwd: "/repo",
    toolCall: { id: "t1", name: "read_file", args: { Path: "/repo/a.ts" } },
  }
  const ag1 = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: agReadPayload,
  })
  assert.equal(ag1.answer, undefined)

  const ag2 = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: agReadPayload,
  })
  assert.deepEqual(ag2.answer, {
    decision: "deny",
    reason:
      'REFUSED: the read is not allowed.\nThe rattorney reading of msg-1 is missing, and the 1 reads before it are used up.\nCall read_request to record the reading of the message (or set "chat": "no task - read-only" for a message that raises no task).\nThe rule lives in the charter clause "contract.reads-before-reading".',
  })

  // Prompt event resets the persisted budget for the session.
  await createReadBudgetTool({ engine, limit: 1, stateDir }).handle({
    kind: "prompt",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
    ide: "antigravity",
    sessionId: "ag-sub-1",
    prompt: "next turn",
  })
  const agReset = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: agReadPayload,
  })
  assert.equal(agReset.answer, undefined)

  // A prompt that a program sent - a wakeup of Antigravity - opens no fresh budget (SRQ-AIA-016).
  await createReadBudgetTool({ engine, limit: 1, stateDir }).handle({
    kind: "prompt",
    origin: "program",
    marks: ["transcript:SYSTEM_MESSAGE"],
    ideDetails: {},
    sources: {},
    ide: "antigravity",
    sessionId: "ag-sub-1",
    prompt: "[Message] task finished",
  })
  const afterWakeup = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: agReadPayload,
  })
  assert.equal((afterWakeup.answer as { decision?: string } | undefined)?.decision, "deny")
})

test("exhausted Antigravity read budget still allows rattorney call_mcp_tool, lazy schema reads, and CLI self-commands", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-read-budget-ag-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const engine = engineWithMissingReading()
  const agAdapter = createAntigravityAdapter()

  // Exhaust the 1-read budget on a regular workspace file read.
  const firstRead = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: "ag-deadlock-1",
      cwd: "/workspace/repo",
      toolCall: { id: "t1", name: "read_file", args: { Path: "/workspace/repo/src/a.ts" } },
    },
  })
  assert.equal(firstRead.answer, undefined)

  // A second ordinary workspace read is refused.
  const secondRead = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: "ag-deadlock-1",
      cwd: "/workspace/repo",
      toolCall: { id: "t2", name: "read_file", args: { Path: "/workspace/repo/src/b.ts" } },
    },
  })
  assert.match(JSON.stringify(secondRead.answer), /"decision":"deny"/)

  // Antigravity call_mcp_tool targeting rattorney request/memory tools stays allowed.
  for (const toolName of ["read_request", "list_open_requests", "add_memory"]) {
    const allowed = await runHook({
      adapter: agAdapter,
      tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "ag-deadlock-1",
        cwd: "/workspace/repo",
        toolCall: {
          id: `mcp-${toolName}`,
          name: "call_mcp_tool",
          args: { ServerName: "rattorney", ToolName: toolName, Arguments: { session: "ag-deadlock-1" } },
        },
      },
    })
    assert.equal(allowed.answer, undefined, `call_mcp_tool(rattorney, ${toolName}) must not be blocked`)
  }

  // Lazy MCP schema reads for rattorney and reqcoon stay allowed; traversal and other servers stay refused.
  for (const schemaPath of [
    "/home/dev/.gemini/antigravity/mcp/rattorney/read_request.json",
    "/home/dev/.gemini/antigravity-cli/mcp/rattorney/instructions.md",
    "/home/dev/.gemini/antigravity-cli/mcp/reqcoon/reqcoon_search.json",
    "/home/dev/.gemini/antigravity/mcp/reqcoon/instructions.md",
  ]) {
    const allowed = await runHook({
      adapter: agAdapter,
      tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "ag-deadlock-1",
        cwd: "/workspace/repo",
        toolCall: { id: "schema", name: "read_file", args: { Path: schemaPath } },
      },
    })
    assert.equal(allowed.answer, undefined, `${schemaPath} must remain readable`)
  }
  for (const blockedPath of [
    "/home/dev/.gemini/antigravity/mcp/rattorney/../../config/config.json",
    "/home/dev/.gemini/antigravity-cli/mcp/reqcoon/../../config/config.json",
    "/home/dev/.gemini/antigravity-cli/mcp/github/get_file_contents.json",
  ]) {
    const refused = await runHook({
      adapter: agAdapter,
      tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "ag-deadlock-1",
        cwd: "/workspace/repo",
        toolCall: {
          id: "blocked-schema",
          name: "read_file",
          args: { Path: blockedPath },
        },
      },
    })
    assert.match(JSON.stringify(refused.answer), /"decision":"deny"/, `${blockedPath} must stay blocked`)
  }

  // rattorney CLI self-commands stay allowed even after the read budget is spent.
  const cliAllowed = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: "ag-deadlock-1",
      cwd: "/workspace/repo",
      toolCall: {
        id: "cli",
        name: "run_command",
        args: { CommandLine: `rattorney request reading --session ag-deadlock-1 --json '{"chat":"ok"}'` },
      },
    },
  })
  assert.equal(cliAllowed.answer, undefined)

  // The requirement search is part of the reading, not a read: it stays allowed (SRQ-RAT-140).
  const searchAllowed = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: "ag-deadlock-1",
      cwd: "/workspace/repo",
      toolCall: {
        id: "reqcoon-mcp",
        name: "call_mcp_tool",
        args: { ServerName: "reqcoon", ToolName: "reqcoon_search", Arguments: { query: "foo" } },
      },
    },
  })
  assert.equal(searchAllowed.answer, undefined, "the requirement search must not be blocked")

  // Every other MCP read still obeys the read budget.
  const otherMcpRefused = await runHook({
    adapter: agAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: "ag-deadlock-1",
      cwd: "/workspace/repo",
      toolCall: {
        id: "other-mcp",
        name: "call_mcp_tool",
        args: { ServerName: "github", ToolName: "get_file_contents", Arguments: { path: "README.md" } },
      },
    },
  })
  assert.match(JSON.stringify(otherMcpRefused.answer), /"decision":"deny"/)
})
