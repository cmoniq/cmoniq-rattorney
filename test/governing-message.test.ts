/**
 * Proves TST-RAT-176 and TST-RAT-177: the message of every prompt and the governing message (SRQ-RAT-176, SRQ-RAT-177, SRQ-RAT-002,
 * SRQ-RAT-140).
 *
 * Every prompt that ide-adapter hands rattorney becomes a message - with its index, origin,
 * agentic IDE, fields and, while `promptProvenance` is enabled, the source of each field. Only
 * a message whose prompt has the origin `user` or `unknown` governs the session: a prompt that a
 * program sent is on record, and the session state stays as it was.
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Action, PromptEvent, PromptOrigin } from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import type { MessageRecord } from "../src/core/model.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { recordRequirementSearch, requirementSearchesOfTurn } from "../src/adapters/requirement-turn.js"
import { DEFAULT_FEATURES, type FeaturesConfig } from "../src/charter/features.js"

const SESSION = "ses_governing"
const REQUEST = { "requested-action": "fix the bug", "expected-result": "the bug is gone" }

function setup(features: FeaturesConfig = DEFAULT_FEATURES) {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const recorded: string[] = []
  const published: string[] = []
  const tool = createSessionContractTool({
    engine,
    store,
    features,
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
    publishContract: async (_ide, sessionId) => {
      published.push(sessionId)
    },
    onPromptRecorded: (_sessionId, saved) => {
      recorded.push(saved.id)
    },
  })
  return { store, engine, tool, recorded, published }
}

/** A prompt of Claude Code with every field the prompt event can carry. */
function promptOf(origin: PromptOrigin, text: string): PromptEvent {
  return {
    kind: "prompt",
    ide: "claude-code",
    sessionId: SESSION,
    prompt: text,
    origin,
    marks: [`test:${origin}`],
    promptId: `prompt-${text}`,
    cwd: "/repo",
    permissionMode: "default",
    ...(origin === "program" ? { sender: { name: "probe", sessionId: "ses_probe", traceId: "trace-1" } } : {}),
    ideDetails: { hook_event_name: "UserPromptSubmit" },
    sources: {
      sessionId: { ide: "claude-code", field: "session_id" },
      prompt: { ide: "claude-code", field: "prompt" },
      promptId: { ide: "claude-code", field: "prompt_id" },
      cwd: { ide: "claude-code", field: "cwd" },
      permissionMode: { ide: "claude-code", field: "permission_mode" },
      "ideDetails.hook_event_name": { ide: "claude-code", field: "hook_event_name" },
    },
  }
}

/** A write of the agent in the checkout of the session. */
const WRITE = { kind: "tool.before", ide: "claude-code", sessionId: SESSION, tool: "edit", path: "/repo/src/app.ts" } as const

function refused(actions: readonly Action[]): boolean {
  return actions.some((action) => action.kind === "refuse")
}

test("every prompt records a message with its index, origin, IDE, fields and sources (SRQ-RAT-176)", async () => {
  const { store, tool } = setup()

  await tool.handle(promptOf("user", "fix the bug"))
  await tool.handle(promptOf("program", "wake up"))
  await tool.handle(promptOf("unknown", "and the test"))

  const records = await store.listMessagesBySession(SESSION)
  assert.deepEqual(
    records.map((record) => [record.index, record.origin, record.ide, record.prompt]),
    [
      [1, "user", "claude-code", "fix the bug"],
      [2, "program", "claude-code", "wake up"],
      [3, "unknown", "claude-code", "and the test"],
    ],
  )
  const [first, second] = records
  assert.equal(first.schemaVersion, 2)
  assert.equal(first.repo, "/repo")
  assert.ok(first.received)
  assert.deepEqual(first.fields, {
    marks: ["test:user"],
    promptId: "prompt-fix the bug",
    cwd: "/repo",
    permissionMode: "default",
    ideDetails: { hook_event_name: "UserPromptSubmit" },
  })
  assert.deepEqual(second.fields?.sender, { name: "probe", sessionId: "ses_probe", traceId: "trace-1" })
  assert.deepEqual(first.sources?.promptId, { ide: "claude-code", field: "prompt_id" })
  assert.deepEqual(first.sources?.["ideDetails.hook_event_name"], { ide: "claude-code", field: "hook_event_name" })
})

test("with promptProvenance disabled no field of a message carries a source (SRQ-RAT-176)", async () => {
  const { store, tool } = setup({ ...DEFAULT_FEATURES, promptProvenance: false })

  await tool.handle(promptOf("user", "fix the bug"))

  const [record] = await store.listMessagesBySession(SESSION)
  assert.equal(record.fields?.promptId, "prompt-fix the bug")
  assert.equal(record.sources, undefined)
})

test("promptProvenance is enabled by default (SRQ-RAT-148)", () => {
  assert.equal(DEFAULT_FEATURES.promptProvenance, true)
})

test("a prompt of origin program records its message and leaves the session state unchanged (SRQ-RAT-177)", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-governing-"))
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateDir
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    rmSync(stateDir, { recursive: true, force: true })
  })
  const { store, engine, tool, recorded, published } = setup()

  await tool.handle(promptOf("user", "fix the bug"))
  const read = await engine.recordReading({ session: SESSION, requests: [REQUEST] })
  assert.equal(read.ok, true, read.message)
  recordRequirementSearch(SESSION, { query: "requirement context", matches: 3 })
  const governing = await engine.governingRecord(SESSION)
  const before = structuredClone(governing)

  await tool.handle(promptOf("program", "wake up"))

  const records = await store.listMessagesBySession(SESSION)
  assert.equal(records.length, 2, "the message of the program prompt is on record")
  assert.equal(records[1].origin, "program")
  assert.deepEqual(await engine.governingRecord(SESSION), before, "the governing message and its requests stay as they were")
  assert.equal(requirementSearchesOfTurn(SESSION).length, 1, "the requirement search of the turn stays")
  assert.deepEqual(recorded, [governing!.id], "the turn of the program prompt starts no new phase")
  assert.deepEqual(published, [SESSION], "the contract state is not published again")
})

test("a session whose only prompt has the origin program is governed by it and accepts a reading (SRQ-RAT-177)", async () => {
  const { engine, tool } = setup()

  await tool.handle(promptOf("program", "wake up"))
  const governing = await engine.governingRecord(SESSION)
  assert.equal(governing?.origin, "program")

  const read = await engine.recordReading({ session: SESSION, requests: [REQUEST] })
  assert.equal(read.ok, true, read.message)
  assert.equal(read.record?.id, governing?.id)
})

test("the write gate follows the governing message (SRQ-RAT-002)", async () => {
  const { engine, tool } = setup()

  await tool.handle(promptOf("user", "fix the bug"))
  assert.equal(refused(await tool.handle(WRITE)), true, "a write before the reading is refused")

  await engine.recordReading({ session: SESSION, requests: [REQUEST] })
  assert.equal(refused(await tool.handle(WRITE)), false, "the reading opens the gate")

  await tool.handle(promptOf("program", "wake up"))
  assert.equal(refused(await tool.handle(WRITE)), false, "a program prompt leaves the gate open")

  await tool.handle(promptOf("unknown", "and the test"))
  assert.equal(refused(await tool.handle(WRITE)), true, "a prompt of origin unknown governs and closes the gate")
})

test("the read budget follows the governing message (SRQ-RAT-140)", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const budget = createReadBudgetTool({ engine, limit: 1 })
  const read = { kind: "tool.before", ide: "claude-code", sessionId: SESSION, tool: "read", path: "/repo/a.ts" } as const

  await engine.recordPrompt({ session: SESSION, prompt: "fix the bug", origin: "user" })
  await engine.recordReading({ session: SESSION, requests: [REQUEST] })
  await engine.recordPrompt({ session: SESSION, prompt: "wake up", origin: "program" })

  for (let i = 0; i < 3; i++) {
    assert.equal(refused(await budget.handle(read)), false, "the reads stay free while the governing message is read")
  }
})

test("a message of schema 1 without an origin governs the session (SRQ-RAT-177)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const legacy: MessageRecord = {
    id: `msg:2026-12-01T00-00-00-000Z:${SESSION}`,
    schemaVersion: 1,
    type: "message",
    session: SESSION,
    received: "2026-12-01T00:00:00.000Z",
    stamp: "2026-12-01T00-00-00-000Z",
    state: "reading",
    prompt: "fix the bug",
    requests: [],
    updatedAt: "2026-12-01T00:00:00.000Z",
  }
  await store.putMessage(legacy)

  const program = await engine.recordPrompt({ session: SESSION, prompt: "wake up", origin: "program" })

  assert.equal(program.index, 2)
  assert.equal((await engine.governingRecord(SESSION))?.id, legacy.id)
})

test("a reading on a governing prompt of origin program refuses self-disclosure and mood but allows facts and higher-goal (SRQ-RAT-177)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses_prog_only", prompt: "Implement task t-123.", origin: "program" })

  const refusedBoth = await engine.recordReading({
    session: "ses_prog_only",
    facts: "Taskybara dispatched task t-123.",
    "self-disclosure": "Program appears busy.",
    mood: [{ target: "task", sentiment: "urgent" }],
    requests: [{ ...REQUEST, "higher-goal": "keep queue moving" }],
  })
  assert.equal(refusedBoth.ok, false)
  assert.equal(refusedBoth.violations?.length, 2)
  assert.deepEqual(
    refusedBoth.violations?.map((v) => v.field).sort(),
    ["mood", "self-disclosure"],
  )
  assert.match(refusedBoth.message, /origin "program"/)
  // Nothing was stored when refused.
  assert.equal((await engine.governingRecord("ses_prog_only"))?.requests.length, 0)

  // Facts and higher-goal remain allowed on origin=program (empty self-disclosure/mood also harmless).
  const accepted = await engine.recordReading({
    session: "ses_prog_only",
    facts: "Taskybara dispatched task t-123.",
    requests: [{ ...REQUEST, "higher-goal": "keep queue moving" }],
  })
  assert.equal(accepted.ok, true)
  const stored = await engine.governingRecord("ses_prog_only")
  assert.equal(stored?.message?.facts, "Taskybara dispatched task t-123.")
  assert.equal(stored?.requests[0]?.reading?.["higher-goal"], "keep queue moving")
})

test("self-disclosure and mood stay allowed on origins user, unknown, and origin-less legacy messages (SRQ-RAT-177)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_user_4ears", prompt: "Fix it now!", origin: "user" })
  const userRes = await engine.recordReading({
    session: "ses_user_4ears",
    facts: "User wants an urgent fix.",
    "self-disclosure": "User is blocked by this failure.",
    mood: [{ target: "failure", sentiment: "urgent" }],
    requests: [REQUEST],
  })
  assert.equal(userRes.ok, true)

  await engine.recordPrompt({ session: "ses_unknown_4ears", prompt: "Please check this.", origin: "unknown" })
  const unknownRes = await engine.recordReading({
    session: "ses_unknown_4ears",
    "self-disclosure": "Speaker prefers verification.",
    mood: [{ target: "check", sentiment: "cautious" }],
    requests: [REQUEST],
  })
  assert.equal(unknownRes.ok, true)

  const legacy: MessageRecord = {
    id: "msg:2026-12-01T00-00-00-000Z:ses_legacy_4ears",
    schemaVersion: 1,
    type: "message",
    session: "ses_legacy_4ears",
    received: "2026-12-01T00:00:00.000Z",
    stamp: "2026-12-01T00:00:00.000Z",
    state: "reading",
    prompt: "Fix legacy bug.",
    requests: [],
    updatedAt: "2026-12-01T00:00:00.000Z",
  }
  await store.putMessage(legacy)
  const legacyRes = await engine.recordReading({
    session: "ses_legacy_4ears",
    "self-disclosure": "User spotted a regression.",
    mood: [{ target: "regression", sentiment: "concerned" }],
    requests: [REQUEST],
  })
  assert.equal(legacyRes.ok, true)
})
