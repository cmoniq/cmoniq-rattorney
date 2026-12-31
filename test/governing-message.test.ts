import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { type Action, createOpenCodeAdapter, createOpenCodeToolHost, type PromptEvent, type PromptOrigin, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import type { MessageRecord } from "../src/core/model.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { recordRequirementSearch, requirementSearchesOfTurn } from "../src/adapters/requirement-turn.js"
import { DEFAULT_FEATURES, type FeaturesConfig } from "../src/charter/features.js"
import { writeCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { buildInstruction, createContractPublisher, createDefaultReadBudgetTool, createDefaultSessionContractTool, loadCharter, phaseInstruction } from "../src/index.js"
import { resolveDefaultStore } from "../src/store/default-store.js"
import { readLimitOf } from "../src/adapters/read-budget.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

// --- governing-message.test.ts ---
{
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

test("after a program notification and a file write, the contract publisher still publishes the governing message (SRQ-RAT-177)", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rattorney-governing-pub-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const service = await startFakeService(t, stateDir)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const publisher = createContractPublisher({ engine, store, program: "claude-code", env: serviceEnv(stateDir) })
  const sessionId = "ses_program_notif_write"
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
    publishContract: async (_ide, sid, input) => {
      await publisher.publish(sid, input)
    },
  })

  await tool.handle({ ...promptOf("user", "fix the contract publisher"), sessionId })
  const reading = await engine.recordReading({
    session: sessionId,
    requests: [{ "requested-action": "fix the contract publisher", "expected-result": "publishes governing message" }],
  })
  assert.equal(reading.ok, true, reading.message)

  // Background command completion notification arrives (origin: program).
  await tool.handle({
    ...promptOf("program", "<task-notification><task-id>bg-1</task-id>done</task-notification>"),
    sessionId,
  })

  // File write triggers contract publication without an explicit input.current.
  await tool.handle({
    kind: "tool.after",
    ide: "claude-code",
    sessionId,
    tool: "Edit",
    path: "/repo/src/adapters/contract-publisher.ts",
    result: "ok",
  })

  const afterWrite = service.publications.at(-1)?.value
  assert.ok(afterWrite, "file write must publish contract state")
  assert.equal(afterWrite.phase, "working", "published phase must stay working (governing message), not reading (notification)")
  const requests = afterWrite.requests as Array<Record<string, unknown>>
  assert.equal(requests.length, 1, "governing message requests must remain published")
  assert.equal(requests[0]!.meaning, "fix the contract publisher")
  assert.deepEqual(afterWrite.paths, ["src/adapters/contract-publisher.ts"])

  // A session whose only prompt has origin program still publishes that prompt as current.
  const progSession = "ses_program_only_publish"
  await engine.recordPrompt({ session: progSession, prompt: "run batch task", origin: "program" })
  await publisher.publish(progSession)
  const progPub = service.publications.at(-1)?.value
  assert.ok(progPub, "program-only session must still publish its contract state")
  assert.equal(progPub.phase, "reading")
})
}

// --- instruction.test.ts ---
{
/**
 * The instruction that the adapter injects.
 *
 * The rules of the request contract live in the charter and nowhere else (D18): the adapter
 * gives the agent every rule of the charter in use, in both phases and in full (SRQ-RAT-037),
 * and adds the interface - the tools and the arguments they take - but no rule of its own
 * (SRQ-RAT-036).
 */

test("the instruction of both phases carries every rule of the charter in use", () => {
  const charter = loadCharter()
  for (const phase of ["request", "clarification"] as const) {
    const text = buildInstruction(phase, "msg:1", charter)
    for (const clause of charter.clauses) {
      if (clause.enabled === false) continue
      assert.ok(text.includes(clause.text), `phase=${phase} clause=${clause.id} is missing`)
    }
  }
})

test("the rules of the contract are in the instruction of both phases, because the charter carries them", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-instr-reqcoon-"))
  const registryPath = join(dir, "cmoniq-tools.json")
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } },
  })
  const charter = loadCharter({ ...process.env, CMONIQ_TOOLS_FILE: registryPath })
  for (const phase of ["request", "clarification"] as const) {
    const text = buildInstruction(phase, "msg:1", charter)
    assert.match(text, /one "requests\[\]" entry per distinct task or deliverable/i, `phase=${phase}`)
    assert.match(text, /never merge two tasks with "then" or "and also"/, `phase=${phase}`)
    assert.match(text, /"title" \(<= 65 chars\)/, `phase=${phase}`)
    assert.match(text, /reqcoon search/, `phase=${phase}`)
    assert.match(text, /"continues": "<id of the request it continues>"/, `phase=${phase}`)
    assert.match(text, /concluded "superseded" in "decisions"/, `phase=${phase}`)
    assert.match(text, /the reading of the newest request is the one the work is aligned against/i, `phase=${phase}`)
    assert.match(text, /the record waits in the state "question"/i, `phase=${phase}`)
    assert.match(text, /a further round is possible/, `phase=${phase}`)
  }
})

test("the adapter adds the interface and the moment, and no rule of its own", () => {
  const charter = loadCharter()
  const instruction = buildInstruction("request", "msg:1", charter)
  const own = phaseInstruction("request", "msg:1")
  // The ATTENTION banner is at the head of both instructions.
  assert.ok(instruction.includes("[rattorney:reading:msg:1] ATTENTION"))
  assert.ok(own.includes("[rattorney:reading:msg:1] ATTENTION"))
  // Every line of the adapter's own text names a tool - the interface, not a rule.
  for (const line of own.split("\n")) {
    if (!line.startsWith("- ")) continue
    assert.match(line, /^- "(read_request|clarify_request|validate_request|list_session_requests)/)
  }
  // And no clause of the charter is written a second time by the adapter.
  for (const clause of charter.clauses) {
    if (clause.enabled === false) continue
    assert.ok(!own.includes(clause.text), `the adapter repeats the clause ${clause.id}`)
  }
})

test("the instruction of a phase names read_request", () => {
  for (const phase of ["request", "clarification"] as const) {
    const text = phaseInstruction(phase, "msg:1")
    assert.match(text, /\[rattorney:reading:msg:1\] ATTENTION/, `phase=${phase}`)
    assert.match(text, /optional "requirements": \["SRQ-RAT-140", "UC-RAT-001"\]/, `phase=${phase}`)
    assert.match(text, /"ambiguity": \{"text", "verdict": "blocking" \| "unimportant"\}/, `phase=${phase}`)
  }
})
}

// --- program-prompt-routes.test.ts ---
{
/** The request that the reading of a session carries. */
const REQUEST = { "requested-action": "fix the bug", "expected-result": "the bug is gone" }

/** The answer of the assistant that the session of the test holds. */
const ANSWER = "the answer of the previous turn"

/** One route that carries a prompt of OpenCode to rattorney. */
interface Route {
  /** The file the route reads and writes - inside the checkout of the session. */
  readonly file: string
  /** Send a prompt of the given origin to the route. */
  prompt(origin: "user" | "program", text: string): Promise<void>
  /** Do a read; the answer says whether the read was refused. */
  read(): Promise<boolean>
  /** Do a write; the answer says whether the write was refused. */
  write(): Promise<boolean>
  /** The messages of the session, in the order they were recorded. */
  messages(): Promise<MessageRecord[]>
  /** The governing message of the session. */
  governing(): Promise<MessageRecord | undefined>
  /** Record the reading of the governing message: the session is authorized then. */
  authorize(): Promise<void>
  /** Set the assistant reply held by the session host. */
  answer(): void
}

/**
 * The machine a route runs in: its own configuration, its own store, its own state.
 *
 * The charter of the sandbox is the shipped one, so the limit of the reads is the limit of
 * the default charter and not a number of the test.
 */
function sandbox(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), "rattorney-program-route-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const overrides = {
    RATTORNEY_CONFIG_DIR: join(home, "config"),
    RATTORNEY_STORE_BACKEND: "local",
    RATTORNEY_SQLITE_PATH: join(home, "store.sqlite"),
    RATTORNEY_READ_BUDGET_DIR: join(home, "read-budget"),
    RATTORNEY_REQUIREMENT_SEARCH_DIR: join(home, "requirement-search"),
    RIZZSTRUCTIONS_STATE_DIR: join(home, "rizzstructions"),
  }
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  return home
}

/**
 * The route of OpenCode today: the program of the ide adapter drives the two tools that
 * the installed registry names.
 */
async function registryRoute(t: TestContext, session: string, opts?: { readLimit?: number }): Promise<Route> {
  const home = sandbox(t)
  const work = join(home, "work")
  mkdirSync(work, { recursive: true })
  if (opts?.readLimit !== undefined) {
    const configDir = join(home, "config")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "charter.json"),
      JSON.stringify({
        schema_version: 1,
        clauses: [{ id: "contract.reads-before-reading", limit: opts.readLimit }],
      }),
      "utf8",
    )
  }
  const sessionMessages: Record<string, unknown[]> = {}
  const contract = createDefaultSessionContractTool()
  contract.attach?.(
    createOpenCodeToolHost(
      { session: { context: async ({ sessionID }) => sessionMessages[sessionID] ?? [] } },
      work,
    ),
  )
  const budget = createDefaultReadBudgetTool()
  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: work },
  )
  const store = resolveDefaultStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const file = join(work, "notes.txt")

  /** A refusal stops the tool call: the route answers with an error. */
  const refused = async (tool: string): Promise<boolean> => {
    try {
      await runHook({
        adapter,
        tools: [contract, budget],
        payload: {
          kind: "tool.before",
          payload: { sessionID: session, tool, input: { filePath: file } },
        },
      })
      if (tool === "read") {
        await runHook({
          adapter,
          tools: [contract, budget],
          payload: {
            kind: "tool.after",
            payload: {
              sessionID: session,
              tool,
              input: { filePath: file },
              status: "completed",
              result: { content: [{ type: "text", text: "notes" }] },
            },
          },
        })
      }
      return false
    } catch {
      return true
    }
  }

  return {
    file,
    async prompt(origin, text) {
      await runHook({
        adapter,
        tools: [contract, budget],
        payload: {
          kind: "prompt",
          payload: { sessionID: session, prompt: { text }, metadata: { origin } },
        },
      })
    },
    read: () => refused("read"),
    write: () => refused("write"),
    messages: () => store.listMessagesBySession(session),
    governing: () => engine.governingRecord(session),
    async authorize() {
      const read = await engine.recordReading({ session, requests: [REQUEST] })
      assert.equal(read.ok, true, read.message)
    },
    answer() {
      sessionMessages[session] = [{ type: "assistant", text: ANSWER }]
    },
  }
}

/** The messages of the session that a program sent. */
async function programRecords(route: Route): Promise<MessageRecord[]> {
  return (await route.messages()).filter((message) => message.origin === "program")
}

test("the registry route records the prompt of a program once and leaves the blocked session as it was", async (t) => {
  const session = "ses_registry_blocked"
  // Default charter ships limit: 0 (no pre-reading read limit); configure an explicit opt-in limit
  // here to verify that a program prompt leaves both the write gate and an exhausted opt-in budget intact.
  const route = await registryRoute(t, session, { readLimit: 2 })
  const limit = readLimitOf(loadCharter())
  assert.equal(limit, 2)

  await route.prompt("user", "fix the bug")

  // The session is blocked: the gate refuses the write and the opt-in reads run out after warnings arrive.
  assert.equal(await route.write(), true, "the write before the reading is refused")
  for (let read = 1; read <= limit; read++) {
    assert.equal(await route.read(), false, `the read ${read} of ${limit} is allowed`)
  }
  assert.equal(await route.read(), true, "the read past the limit is refused")

  const governing = await route.governing()
  assert.ok(governing, "the message of the developer governs the session")
  const before = structuredClone(governing)

  await route.prompt("program", "wake up")

  const records = await programRecords(route)
  assert.equal(records.length, 1, "the message of the program prompt is on record exactly once")
  assert.equal(records[0].prompt, "wake up")
  assert.deepEqual(await route.governing(), before, "the governing message stays as it was")
  assert.equal(await route.write(), true, "the gate still refuses the write")
  assert.equal(await route.read(), true, "the reads that are left stay as they were")
})

test("the registry route records the prompt of a program once and leaves the authorized session as it was", async (t) => {
  const session = "ses_registry_authorized"
  const route = await registryRoute(t, session)

  await route.prompt("user", "fix the bug")
  await route.authorize()

  assert.equal(await route.write(), false, "the reading opens the gate")
  assert.equal(await route.read(), false, "the reads are free while the reading is on record")

  const governing = await route.governing()
  assert.ok(governing, "the message of the developer governs the session")
  const before = structuredClone(governing)

  await route.prompt("program", "wake up")

  const records = await programRecords(route)
  assert.equal(records.length, 1, "the message of the program prompt is on record exactly once")
  assert.deepEqual(await route.governing(), before, "the governing message stays as it was")
  assert.equal(await route.write(), false, "the gate stays open")
  assert.equal(await route.read(), false, "the reads stay free")
})

test("the registry route captures the reply of the previous turn on a prompt of the developer, not on a prompt of a program", async (t) => {
  const session = "ses_registry_reply"
  const route = await registryRoute(t, session)

  await route.prompt("user", "fix the bug")
  route.answer()

  await route.prompt("program", "wake up")
  const afterProgram = await route.messages()
  assert.equal(
    afterProgram.find((message) => message.prompt === "fix the bug")?.response,
    undefined,
    "a prompt of a program captures no reply",
  )

  await route.prompt("user", "and the test")
  const afterUser = await route.messages()
  assert.equal(
    afterUser.find((message) => message.prompt === "fix the bug")?.response,
    ANSWER,
    "a prompt of the developer captures the reply of the previous turn",
  )
})
}
