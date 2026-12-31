/**
 * The read budget rides on the read result of the real OpenCode.
 *
 * The payloads are the ones recorded from OpenCode 2.5.1; they live in the package of the
 * interface, which owns the fixtures of every agentic IDE.
 */

import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createAntigravityAdapter, createClaudeCodeAdapter, createOpenCodeAdapter, loadRegisteredIdeTools, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { createDefaultReadBudgetTool, createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { readLimitOf } from "../src/adapters/read-budget.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { registerRattorney } from "../src/skills/registry-entry.js"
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

test("file-backed state persists read counts, confirmed warning delivery, and the refusal in Antigravity across subprocesses", async (t) => {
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

  // In Antigravity the warning waits for the next call of the model: read 5 is refused after the confirmed warnings.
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
    if (i === 5) {
      assert.match(JSON.stringify(agBefore.answer), /"decision":"deny"/, "read 5 is past the limit of 4")
      break
    }
    assert.equal(agBefore.answer, undefined, `Antigravity read ${i} is within the limit`)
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
    assert.deepEqual(agAfter.outcomes[0]?.actions.map(({ status, boundary }) => ({ status, boundary })), [
      { status: "emitted", boundary: "next-model-call" },
    ])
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

test("registerRattorney + loadRegisteredIdeTools enforces the opt-in limit in Claude Code and in Antigravity", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-registry-hooks-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const configDir = join(tmp, "config")
  const registryPath = join(tmp, "cmoniq-tools.json")
  mkdirSync(configDir, { recursive: true })
  const envOverrides: Record<string, string> = {
    RATTORNEY_CONFIG_DIR: configDir,
    RATTORNEY_STORE_BACKEND: "local",
    RATTORNEY_SQLITE_PATH: join(tmp, "store.sqlite"),
    RATTORNEY_READ_BUDGET_DIR: join(tmp, "read-budget"),
    RATTORNEY_REQUIREMENT_SEARCH_DIR: join(tmp, "requirement-search"),
    CMONIQ_TOOLS_FILE: registryPath,
  }
  const previousEnv = Object.fromEntries(Object.keys(envOverrides).map((key) => [key, process.env[key]]))
  Object.assign(process.env, envOverrides)
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  registerRattorney(process.env, registryPath)

  // 1. Default charter (limit: 0): both hooks load from cmoniq-tools.json and reads stay unlimited.
  const defaultTools = await loadRegisteredIdeTools({ env: process.env })
  assert.deepEqual(
    defaultTools.map((tool) => tool.id),
    ["rattorney-session-contract", "rattorney-read-budget"],
  )
  const ccAdapter = createClaudeCodeAdapter()
  const ccDefaultSession = "ses_reg_default_cc"
  await runHook({
    adapter: ccAdapter,
    tools: defaultTools,
    payload: {
      hook_event_name: "UserPromptSubmit",
      session_id: ccDefaultSession,
      prompt: "inspect the workspace",
      cwd: tmp,
    },
  })
  for (let i = 1; i <= 5; i++) {
    const before = await runHook({
      adapter: ccAdapter,
      tools: defaultTools,
      payload: {
        hook_event_name: "PreToolUse",
        session_id: ccDefaultSession,
        tool_name: "Read",
        tool_input: { file_path: join(tmp, `file-${i}.txt`) },
        cwd: tmp,
      },
    })
    assert.equal(before.stdout.includes("deny"), false, `default charter read ${i} must pass`)
  }

  // 2. Opt-in positive limit (limit: 2): Claude Code confirms warning delivery via onHandoff and refuses read 3;
  //    Antigravity cannot carry attach so read 3 stays allowed.
  writeFileSync(
    join(configDir, "charter.json"),
    JSON.stringify({
      schema_version: 1,
      clauses: [{ id: "contract.reads-before-reading", limit: 2 }],
    }),
    "utf8",
  )
  const limitedTools = await loadRegisteredIdeTools({ env: process.env })
  assert.equal(typeof limitedTools[1]?.onHandoff, "function", "loaded read-budget hook must retain onHandoff")

  const ccLimitedSession = "ses_reg_limited_cc"
  await runHook({
    adapter: ccAdapter,
    tools: limitedTools,
    payload: {
      hook_event_name: "UserPromptSubmit",
      session_id: ccLimitedSession,
      prompt: "check config",
      cwd: tmp,
    },
  })
  for (let i = 1; i <= 2; i++) {
    const before = await runHook({
      adapter: ccAdapter,
      tools: limitedTools,
      payload: {
        hook_event_name: "PreToolUse",
        session_id: ccLimitedSession,
        tool_name: "Read",
        tool_input: { file_path: join(tmp, `optin-${i}.txt`) },
        cwd: tmp,
      },
    })
    assert.equal(before.stdout.includes("deny"), false, `Claude Code opt-in read ${i} of 2 must pass`)
    const after = await runHook({
      adapter: ccAdapter,
      tools: limitedTools,
      payload: {
        hook_event_name: "PostToolUse",
        session_id: ccLimitedSession,
        tool_name: "Read",
        tool_input: { file_path: join(tmp, `optin-${i}.txt`) },
        tool_response: { content: "ok" },
        cwd: tmp,
      },
    })
    assert.match(after.stdout, /read \d+ of 2/, `Claude Code read ${i} must carry attach warning`)
  }
  const ccRead3 = await runHook({
    adapter: ccAdapter,
    tools: limitedTools,
    payload: {
      hook_event_name: "PreToolUse",
      session_id: ccLimitedSession,
      tool_name: "Read",
      tool_input: { file_path: join(tmp, "optin-3.txt") },
      cwd: tmp,
    },
  })
  assert.match(ccRead3.stdout, /"permissionDecision":"deny"/, "Claude Code read 3 past opt-in limit must refuse")
  assert.match(ccRead3.stdout, /the read is not allowed/, "refusal must come from read-budget hook")

  const agAdapter = createAntigravityAdapter()
  const agLimitedSession = "ses_reg_limited_ag"
  await runHook({
    adapter: agAdapter,
    tools: limitedTools,
    payload: {
      hookEventName: "PreInvocation",
      conversationId: agLimitedSession,
      invocationNum: 0,
      lastUserInput: "check config on antigravity",
      cwd: tmp,
    },
  })
  for (let i = 1; i <= 3; i++) {
    const before = await runHook({
      adapter: agAdapter,
      tools: limitedTools,
      payload: {
        hookEventName: "PreToolUse",
        conversationId: agLimitedSession,
        cwd: tmp,
        toolCall: { id: `ag-${i}`, name: "read_file", args: { Path: join(tmp, `ag-${i}.txt`) } },
      },
    })
    assert.equal(before.stdout.includes("deny"), i === 3, `Antigravity read ${i} against the limit of 2`)
    if (i === 3) break
    const after = await runHook({
      adapter: agAdapter,
      tools: limitedTools,
      payload: {
        hookEventName: "PostToolUse",
        conversationId: agLimitedSession,
        cwd: tmp,
        toolCall: { id: `ag-${i}`, name: "read_file", args: { Path: join(tmp, `ag-${i}.txt`) } },
        toolResult: { output: "ok" },
      },
    })
    const rbOutcome = after.outcomes.find((o) => o.tool === "rattorney-read-budget")
    assert.equal(rbOutcome?.actions[0]?.status, "emitted", `Antigravity read ${i} brings its warning`)
  }
})
