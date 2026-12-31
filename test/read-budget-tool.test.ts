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
import { createDefaultReadBudgetTool, createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { readLimitOf } from "../src/adapters/read-budget.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { DEFAULT_CHARTER } from "../src/charter/default-charter.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import type { MessageRecord } from "../src/core/model.js"
import { MemoryStore } from "../src/store/memory.js"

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

test("default charter sets limit: 0 so reads stay unlimited while gate.reading still refuses writes (SRQ-RAT-140)", async () => {
  assert.equal(readLimitOf(DEFAULT_CHARTER), 0)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  await engine.recordPrompt({ session: "ses-default-1", prompt: "inspect and fix" })

  const budget = createReadBudgetTool({ engine, limit: readLimitOf(DEFAULT_CHARTER) })
  const contract = createSessionContractTool({
    engine,
    store,
    features: DEFAULT_FEATURES,
    defaultCwd: "/repo",
  })

  // Six reads before any reading pass on both OpenCode and Antigravity with zero warnings or refusals.
  const agAdapter = createAntigravityAdapter()
  for (let i = 1; i <= 6; i++) {
    const res = await runHook({
      adapter: agAdapter,
      tools: [budget],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "ses-default-1",
        cwd: "/repo",
        toolCall: { id: `r-${i}`, name: "read_file", args: { Path: `/repo/file-${i}.ts` } },
      },
    })
    assert.equal(res.answer, undefined, `Antigravity read ${i} must pass under default limit 0`)
  }

  // First consequential commitment (write) is still refused by gate.reading until read_request is recorded.
  const writeBeforeReading = await runHook({
    adapter: agAdapter,
    tools: [contract, budget],
    payload: {
      hookEventName: "PreToolUse",
      conversationId: "ses-default-1",
      cwd: "/repo",
      toolCall: { id: "w-1", name: "edit_file", args: { Path: "/repo/a.ts" } },
    },
  })
  assert.equal((writeBeforeReading.answer as { decision?: string } | undefined)?.decision, "deny")
  assert.match(JSON.stringify(writeBeforeReading.answer), /read_request/)
})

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

test("a read past an opt-in limit is refused only after a warning reaches a confirmed host boundary", async () => {
  const tool = createReadBudgetTool({ engine: engineWithMissingReading(), limit: 1 })
  const adapter = createOpenCodeAdapter({})
  const before = payload("read.json")

  // Parallel or pre-warning reads before tool.after confirms delivery are never refused.
  await runHook({ adapter, tools: [tool], payload: before })
  await runHook({ adapter, tools: [tool], payload: before })

  // Unattachable OpenCode tool.after (no content/output field -> status "unconfirmed") still does not arm refusal.
  const unattachableAfter = structuredClone(payload("read-after.json")) as {
    kind: string
    payload: Record<string, unknown>
  }
  unattachableAfter.payload.result = { metadata: { truncated: false } }
  const unconfirmed = await runHook({ adapter, tools: [tool], payload: unattachableAfter })
  assert.equal(unconfirmed.outcomes[0]?.actions[0]?.status, "unconfirmed")
  await runHook({ adapter, tools: [tool], payload: before })

  // Once an attachable tool.after confirms warning delivery ("emitted"), the next read past limit is refused.
  const confirmed = await runHook({ adapter, tools: [tool], payload: payload("read-after.json") })
  assert.equal(confirmed.outcomes[0]?.actions[0]?.status, "emitted")

  let refusal = ""
  try {
    await runHook({ adapter, tools: [tool], payload: before })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  assert.match(refusal, /REFUSED: the read is not allowed/)
})

test("file-backed state persists read counts, confirmed warning delivery, and attach-less host exemption across subprocesses", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-read-budget-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const engine = engineWithMissingReading()

  // Subprocess 1: PreToolUse read 1 in Claude Code -> allowed, persists used=1 and pending warning.
  const ccAdapter = createClaudeCodeAdapter()
  const ccReadBefore = {
    hook_event_name: "PreToolUse",
    session_id: "cc-sub-1",
    tool_name: "Read",
    tool_input: { file_path: "/repo/a.ts" },
  }
  const ccReadAfter = {
    hook_event_name: "PostToolUse",
    session_id: "cc-sub-1",
    tool_name: "Read",
    tool_input: { file_path: "/repo/a.ts" },
    tool_response: { text: "ok" },
  }
  const before1 = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: ccReadBefore,
  })
  assert.equal(before1.answer, undefined)

  // Subprocess 2: PostToolUse read 1 in Claude Code -> delivers warning and persists notified=true via onHandoff.
  const after1 = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: ccReadAfter,
  })
  assert.match(JSON.stringify(after1.answer), /rattorney: read 1 of 1 before the rattorney reading/)
  assert.equal(after1.outcomes[0]?.actions[0]?.status, "emitted")

  // Subprocess 3: PreToolUse read 2 -> refused because persisted count exceeds limit=1 and warning was confirmed.
  const before2 = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      ...ccReadBefore,
      tool_input: { file_path: "/repo/b.ts" },
    },
  })
  assert.match(JSON.stringify(before2.answer), /"permissionDecision":"deny"/)
  assert.match(JSON.stringify(before2.answer), /REFUSED: the read is not allowed/)

  // Prompt event resets the persisted budget (and notified flag) for the session.
  await createReadBudgetTool({ engine, limit: 1, stateDir }).handle({
    kind: "prompt",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
    ide: "claude-code",
    sessionId: "cc-sub-1",
    prompt: "next turn",
  })
  const ccResetBefore = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: ccReadBefore,
  })
  assert.equal(ccResetBefore.answer, undefined)
  await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: ccReadAfter,
  })

  // A prompt that a program sent opens no fresh budget: the exhausted + notified state stays intact (SRQ-AIA-016).
  await createReadBudgetTool({ engine, limit: 1, stateDir }).handle({
    kind: "prompt",
    origin: "program",
    marks: ["transcript:SYSTEM_MESSAGE"],
    ideDetails: {},
    sources: {},
    ide: "claude-code",
    sessionId: "cc-sub-1",
    prompt: "[Message] task finished",
  })
  const afterWakeup = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: ccReadBefore,
  })
  assert.match(JSON.stringify(afterWakeup.answer), /"permissionDecision":"deny"/)

  // Antigravity cannot carry attach: even with an explicit opt-in limit=4 (or limit=1), read 5+ passes without refusal.
  const agAdapter = createAntigravityAdapter()
  for (let i = 1; i <= 5; i++) {
    const agBefore = await runHook({
      adapter: agAdapter,
      tools: [createReadBudgetTool({ engine, limit: 4, stateDir })],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "ag-sub-1",
        cwd: "/repo",
        toolCall: { id: `t${i}`, name: "read_file", args: { Path: `/repo/file-${i}.ts` } },
      },
    })
    assert.equal(agBefore.answer, undefined, `Antigravity read ${i} must pass without confirmed attach warning`)
    const agAfter = await runHook({
      adapter: agAdapter,
      tools: [createReadBudgetTool({ engine, limit: 4, stateDir })],
      payload: {
        hookEventName: "PostToolUse",
        conversationId: "ag-sub-1",
        cwd: "/repo",
        toolCall: { id: `t${i}`, name: "read_file", args: { Path: `/repo/file-${i}.ts` } },
        toolResult: { output: "file contents" },
      },
    })
    assert.equal(agAfter.outcomes[0]?.actions[0]?.status, "uncarried")
  }
})

test("exhausted opt-in read budget still allows rattorney MCP tools, lazy schema reads, CLI self-commands, and requirement searches", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-read-budget-exempt-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const engine = engineWithMissingReading()
  const ccAdapter = createClaudeCodeAdapter()

  // Exhaust the opt-in 1-read budget on an attach-capable host (Claude Code) and confirm warning delivery.
  const firstRead = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-deadlock-1",
      cwd: "/workspace/repo",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/repo/src/a.ts" },
    },
  })
  assert.equal(firstRead.answer, undefined)
  const firstAfter = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PostToolUse",
      session_id: "cc-deadlock-1",
      cwd: "/workspace/repo",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/repo/src/a.ts" },
      tool_response: { text: "ok" },
    },
  })
  assert.equal(firstAfter.outcomes[0]?.actions[0]?.status, "emitted")

  // A second ordinary workspace read is refused with the expected message.
  const secondRead = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-deadlock-1",
      cwd: "/workspace/repo",
      tool_name: "Read",
      tool_input: { file_path: "/workspace/repo/src/b.ts" },
    },
  })
  assert.match(JSON.stringify(secondRead.answer), /"permissionDecision":"deny"/)
  assert.match(
    JSON.stringify(secondRead.answer),
    /The rattorney reading of msg-1 is missing, and the 1 reads before it are used up\./,
  )

  // Rattorney request/memory MCP tools stay allowed.
  for (const toolName of ["read_request", "list_open_requests", "add_memory"]) {
    const allowed = await runHook({
      adapter: ccAdapter,
      tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "cc-deadlock-1",
        cwd: "/workspace/repo",
        tool_name: `mcp__rattorney__${toolName}`,
        tool_input: { session: "cc-deadlock-1" },
      },
    })
    assert.equal(allowed.answer, undefined, `mcp__rattorney__${toolName} must not be blocked`)
  }

  // Lazy MCP schema reads for rattorney and reqcoon stay allowed; traversal and other servers stay refused.
  for (const schemaPath of [
    "/home/dev/.gemini/antigravity/mcp/rattorney/read_request.json",
    "/home/dev/.gemini/antigravity-cli/mcp/rattorney/instructions.md",
    "/home/dev/.gemini/antigravity-cli/mcp/reqcoon/reqcoon_search.json",
    "/home/dev/.gemini/antigravity/mcp/reqcoon/instructions.md",
  ]) {
    const allowed = await runHook({
      adapter: ccAdapter,
      tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "cc-deadlock-1",
        cwd: "/workspace/repo",
        tool_name: "Read",
        tool_input: { file_path: schemaPath },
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
      adapter: ccAdapter,
      tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "cc-deadlock-1",
        cwd: "/workspace/repo",
        tool_name: "Read",
        tool_input: { file_path: blockedPath },
      },
    })
    assert.match(JSON.stringify(refused.answer), /"permissionDecision":"deny"/, `${blockedPath} must stay blocked`)
  }

  // rattorney CLI self-commands stay allowed even after the read budget is spent.
  const cliAllowed = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-deadlock-1",
      cwd: "/workspace/repo",
      tool_name: "Bash",
      tool_input: { command: `rattorney request reading --session cc-deadlock-1 --json '{"chat":"ok"}'` },
    },
  })
  assert.equal(cliAllowed.answer, undefined)

  // The requirement search is part of the reading, not a read: it stays allowed (SRQ-RAT-140).
  const searchAllowed = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-deadlock-1",
      cwd: "/workspace/repo",
      tool_name: "mcp__reqcoon__reqcoon_search",
      tool_input: { query: "foo" },
    },
  })
  assert.equal(searchAllowed.answer, undefined, "the requirement search must not be blocked")

  // Every other MCP read still obeys the exhausted opt-in read budget.
  const otherMcpRefused = await runHook({
    adapter: ccAdapter,
    tools: [createReadBudgetTool({ engine, limit: 1, stateDir })],
    payload: {
      hook_event_name: "PreToolUse",
      session_id: "cc-deadlock-1",
      cwd: "/workspace/repo",
      tool_name: "mcp__github__get_file_contents",
      tool_input: { path: "README.md" },
    },
  })
  assert.match(JSON.stringify(otherMcpRefused.answer), /"permissionDecision":"deny"/)
})
