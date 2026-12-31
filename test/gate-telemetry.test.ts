import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAntigravityAdapter, createClaudeCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import type { LogEvent, LogSink, Logger } from "@cmoniq/cmoniq-logging"
import { createLogger } from "@cmoniq/cmoniq-logging"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { evaluatePrimaryCheckoutGuard } from "../src/adapters/primary-checkout-guard.js"
import { evaluateWriteScopeAndOverlaps } from "../src/adapters/session-contract-scope.js"
import { evaluateRequirementWriteGate } from "../src/adapters/session-requirement-gate.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import {
  MAIN_GUARD_ALLOWED,
  MAIN_GUARD_REFUSED,
  PRIMARY_CHECKOUT_ALLOWED,
  PRIMARY_CHECKOUT_REFUSED,
  READ_LIMIT_ALLOWED,
  READ_LIMIT_REFUSED,
  REQUIREMENT_GATE_ALLOWED,
  REQUIREMENT_GATE_REFUSED,
  SCOPE_GATE_ALLOWED,
  SCOPE_GATE_REFUSED,
  WRITE_GATE_ALLOWED,
  WRITE_GATE_REFUSED,
} from "../src/logging/events.js"
import { recordHookGateEvent, resolveTelemetryMode } from "../src/logging/gate-telemetry.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { MemoryStore } from "../src/store/memory.js"
import { VERSION } from "../src/version.js"

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Capture all LogEvents emitted through the global rattorney logger during `fn`. */
async function withCapturedEvents(fn: (events: LogEvent[]) => Promise<void> | void): Promise<void> {
  const events: LogEvent[] = []
  const sink: LogSink = {
    name: "memory-capture",
    minLevel: "DEBUG",
    write(event: LogEvent): void {
      events.push(event)
    },
  }
  const logger = createLogger({
    name: "rattorney",
    console: false,
    file: false,
    level: "DEBUG",
    sinks: [sink],
  })
  setLogger(logger)
  try {
    await fn(events)
  } finally {
    closeLogger()
  }
}

/** Assert every §5 invariant field is present and well-formed on a gate telemetry event. */
function assertGateTelemetryFields(
  event: LogEvent | undefined,
  expected: {
    readonly eventName: string
    readonly operation: string
    readonly outcome: "allowed" | "refused"
    readonly reason: string
    readonly origin?: string
    readonly workKey?: string
    readonly mode?: "interactive" | "batch" | "audit" | "test"
  },
): void {
  assert.ok(event, `expected event ${expected.eventName} to be emitted`)
  assert.equal(event.event, expected.eventName)
  const fields = event.fields ?? {}
  assert.match(String(fields.utc_time), ISO_UTC_PATTERN)
  assert.match(String(fields.dedup_id), UUID_PATTERN)
  assert.equal(fields.tool_version, VERSION)
  assert.equal(fields.operation, expected.operation)
  assert.equal(fields.outcome, expected.outcome)
  assert.equal(fields.reason, expected.reason)
  if (expected.origin === undefined) {
    assert.equal("origin" in fields, false)
  } else {
    assert.equal(fields.origin, expected.origin)
  }
  if (expected.workKey !== undefined) {
    assert.equal(fields.work_key, expected.workKey)
  } else {
    assert.ok(typeof fields.work_key === "string" && fields.work_key.length > 0)
  }
  assert.equal(fields.mode, expected.mode ?? "test")
}

/** Create a temporary workspace with one registered Reqcoon project for requirement-gate tests. */
function createRequirementWorkspace(): {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), "rattorney-gate-tel-req-"))
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(root, "demo", "src"), { recursive: true })
  writeFileSync(
    join(root, ".reqcoon", "projects", "demo.json"),
    JSON.stringify({
      system: { id: "demo", prefix: "DEM" },
      coverage: { tracked_impl: ["demo/src"] },
    }) + "\n",
    "utf8",
  )
  const toolsFile = join(root, "cmoniq-tools.json")
  writeFileSync(
    toolsFile,
    JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }),
    "utf8",
  )
  return {
    root,
    env: { ...process.env, CMONIQ_TOOLS_FILE: toolsFile },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("all 6 IDE hook gates emit structured refusal and success denominator events with §5 fields", async () => {
  await withCapturedEvents(async (events) => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)

    // 1. Write gate (refused -> allowed)
    const contractTool = createSessionContractTool({
      engine,
      store,
      defaultCwd: "/repo",
      resolveFacts: () => ({
        repoRoot: "/repo",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git/worktrees/feat",
        branch: "feat/telemetry",
        isPrimaryCheckout: false,
      }),
      guardMode: () => "block",
      checkoutGuardMode: () => "block",
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    })

    await contractTool.handle({
      kind: "prompt",
      ide: "opencode",
      sessionId: "s-write",
      prompt: "PRIVATE PROMPT TEXT THAT MUST NEVER BE LOGGED",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    const writeRefused = await contractTool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-write",
      tool: "edit",
      path: "/repo/src/app.ts",
    })
    assert.equal(writeRefused[0]?.kind, "refuse")

    const writeRefusedEvent = events.find((e) => e.event === WRITE_GATE_REFUSED)
    const record = await engine.governingRecord("s-write")
    assert.ok(record)
    assertGateTelemetryFields(writeRefusedEvent, {
      eventName: WRITE_GATE_REFUSED,
      operation: "hook.write_gate",
      outcome: "refused",
      reason: "state_reading",
      origin: "opencode",
      workKey: record.id,
    })

    await engine.recordReading({
      session: "s-write",
      facts: "FREE FORM NOTE NEVER LOGGED",
      requests: [{ "requested-action": "edit app", "expected-result": "edited" }],
    })
    const writeAllowed = await contractTool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-write",
      tool: "edit",
      path: "/repo/src/app.ts",
    })
    assert.deepEqual(writeAllowed, [])

    const writeAllowedEvent = events.find((e) => e.event === WRITE_GATE_ALLOWED)
    assertGateTelemetryFields(writeAllowedEvent, {
      eventName: WRITE_GATE_ALLOWED,
      operation: "hook.write_gate",
      outcome: "allowed",
      reason: "allowed",
      origin: "opencode",
      workKey: record.id,
    })

    // 2. Main guard (allowed in linked worktree above, refused on primary main checkout)
    const mainAllowedEvent = events.find((e) => e.event === MAIN_GUARD_ALLOWED)
    assertGateTelemetryFields(mainAllowedEvent, {
      eventName: MAIN_GUARD_ALLOWED,
      operation: "hook.main_guard",
      outcome: "allowed",
      reason: "allowed",
      origin: "opencode",
      workKey: record.id,
    })

    const mainBlockTool = createSessionContractTool({
      engine,
      store,
      defaultCwd: "/repo",
      resolveFacts: () => ({
        repoRoot: "/repo",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git",
        branch: "main",
        isPrimaryCheckout: true,
      }),
      guardMode: () => "block",
      checkoutGuardMode: () => "off",
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    })
    const mainRefused = await mainBlockTool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "s-write",
      tool: "edit",
      path: "/repo/src/app.ts",
    })
    assert.equal(mainRefused[0]?.kind, "refuse")
    assertGateTelemetryFields(
      events.find((e) => e.event === MAIN_GUARD_REFUSED),
      {
        eventName: MAIN_GUARD_REFUSED,
        operation: "hook.main_guard",
        outcome: "refused",
        reason: "main_branch_block",
        origin: "claude-code",
        workKey: record.id,
      },
    )

    // 3. Primary-checkout guard (refused + allowed denominator)
    const primaryFacts = {
      repoRoot: "/primary-repo",
      repoCommon: "/primary-repo/.git",
      gitDir: "/primary-repo/.git",
      branch: "feat/on-primary",
      isPrimaryCheckout: true,
    }
    const checkoutRefused = evaluatePrimaryCheckoutGuard({
      sessionId: "s-checkout",
      dir: "/primary-repo",
      facts: primaryFacts,
      tool: "edit",
      input: { path: "/primary-repo/src/index.ts" },
      rawWrittenPaths: ["/primary-repo/src/index.ts"],
      resolveFacts: () => primaryFacts,
      checkoutGuardModeOf: () => "block",
      origin: "antigravity",
      workKey: "msg:primary-1",
    })
    assert.equal(checkoutRefused.action, "block")
    assertGateTelemetryFields(
      events.find((e) => e.event === PRIMARY_CHECKOUT_REFUSED),
      {
        eventName: PRIMARY_CHECKOUT_REFUSED,
        operation: "hook.primary_checkout_guard",
        outcome: "refused",
        reason: "primary_checkout_write",
        origin: "antigravity",
        workKey: "msg:primary-1",
      },
    )

    const checkoutAllowed = evaluatePrimaryCheckoutGuard({
      sessionId: "s-checkout",
      dir: "/primary-repo/.worktrees/s-checkout",
      facts: {
        repoRoot: "/primary-repo/.worktrees/s-checkout",
        repoCommon: "/primary-repo/.git",
        gitDir: "/primary-repo/.git/worktrees/s-checkout",
        branch: "session/s-checkout",
        isPrimaryCheckout: false,
      },
      tool: "edit",
      input: { path: "/primary-repo/.worktrees/s-checkout/src/index.ts" },
      rawWrittenPaths: ["/primary-repo/.worktrees/s-checkout/src/index.ts"],
      resolveFacts: () => undefined,
      checkoutGuardModeOf: () => "block",
      origin: "antigravity",
      workKey: "msg:primary-1",
    })
    assert.equal(checkoutAllowed.action, "allow")
    const primaryAllowedEvents = events.filter((e) => e.event === PRIMARY_CHECKOUT_ALLOWED)
    assert.ok(primaryAllowedEvents.length >= 1)
    assertGateTelemetryFields(primaryAllowedEvents.at(-1), {
      eventName: PRIMARY_CHECKOUT_ALLOWED,
      operation: "hook.primary_checkout_guard",
      outcome: "allowed",
      reason: "allowed",
      origin: "antigravity",
      workKey: "msg:primary-1",
    })

    // 4. Scope gate (refused contender NEVER attributed to holder's session/request, plus allowed)
    await engine.recordPrompt({ session: "s-holder", prompt: "holder work", repo: "/repo" })
    await engine.recordReading({
      session: "s-holder",
      requests: [{ "requested-action": "edit shared", "expected-result": "done" }],
    })
    await engine.recordWrittenPaths("s-holder", ["src/shared.ts"])

    const scopeRefused = await evaluateWriteScopeAndOverlaps({
      engine,
      sessionId: "s-contender",
      repoRoot: "/repo",
      written: ["src/shared.ts"],
      warnedOverlaps: new Set(),
      origin: "codex",
      workKey: "msg:contender-1",
    })
    assert.equal(scopeRefused.refused?.kind, "refuse")
    const scopeRefusedEvent = events.find((e) => e.event === SCOPE_GATE_REFUSED)
    assertGateTelemetryFields(scopeRefusedEvent, {
      eventName: SCOPE_GATE_REFUSED,
      operation: "hook.scope_gate",
      outcome: "refused",
      reason: "shared_file_scope_conflict",
      origin: "codex",
      workKey: "msg:contender-1",
    })
    assert.equal(JSON.stringify(scopeRefusedEvent?.fields ?? {}).includes("s-holder"), false)

    const scopeAllowed = await evaluateWriteScopeAndOverlaps({
      engine,
      sessionId: "s-contender",
      repoRoot: "/repo",
      written: ["src/unclaimed.ts"],
      warnedOverlaps: new Set(),
      origin: "codex",
      workKey: "msg:contender-1",
    })
    assert.equal(scopeAllowed.refused, undefined)
    assertGateTelemetryFields(
      events.filter((e) => e.event === SCOPE_GATE_ALLOWED).at(-1),
      {
        eventName: SCOPE_GATE_ALLOWED,
        operation: "hook.scope_gate",
        outcome: "allowed",
        reason: "allowed",
        origin: "codex",
        workKey: "msg:contender-1",
      },
    )

    // 5. Requirement coverage gate (refused -> allowed)
    const reqWs = createRequirementWorkspace()
    try {
      await engine.recordPrompt({ session: "s-req", prompt: "edit demo", repo: reqWs.root })
      await engine.recordReading({
        session: "s-req",
        requests: [{ "requested-action": "edit demo", "expected-result": "done" }],
      })
      const reqRefused = await evaluateRequirementWriteGate({
        engine,
        sessionId: "s-req",
        repoRoot: reqWs.root,
        written: ["demo/src/app.ts"],
        features: { ...DEFAULT_FEATURES, reqcoonLookup: true },
        env: reqWs.env,
        origin: "opencode",
        workKey: "msg:req-1",
      })
      assert.equal(reqRefused.allowed, false)
      assertGateTelemetryFields(
        events.find((e) => e.event === REQUIREMENT_GATE_REFUSED),
        {
          eventName: REQUIREMENT_GATE_REFUSED,
          operation: "hook.requirement_coverage",
          outcome: "refused",
          reason: "missing_requirement_coverage",
          origin: "opencode",
          workKey: "msg:req-1",
        },
      )

      const reqRecord = await engine.governingRecord("s-req")
      assert.ok(reqRecord)
      reqRecord.requests[0]!.reading = {
        ...reqRecord.requests[0]!.reading,
        requirementContext: {
          source: "search",
          queries: [{ query: "demo", matches: 1, projects: ["demo"] }],
        },
      }
      await store.putMessage(reqRecord)

      const reqAllowed = await evaluateRequirementWriteGate({
        engine,
        sessionId: "s-req",
        repoRoot: reqWs.root,
        written: ["demo/src/app.ts"],
        features: { ...DEFAULT_FEATURES, reqcoonLookup: true },
        env: reqWs.env,
        origin: "opencode",
        workKey: "msg:req-1",
      })
      assert.equal(reqAllowed.allowed, true)
      assertGateTelemetryFields(
        events.find((e) => e.event === REQUIREMENT_GATE_ALLOWED),
        {
          eventName: REQUIREMENT_GATE_ALLOWED,
          operation: "hook.requirement_coverage",
          outcome: "allowed",
          reason: "allowed",
          origin: "opencode",
          workKey: "msg:req-1",
        },
      )
    } finally {
      reqWs.cleanup()
    }

    // 6. Read limit gate (allowed denominator -> confirmed warning -> refused on attach-capable host;
    //    no_confirmed_warning allow on attach-less host Antigravity)
    await engine.recordPrompt({ session: "s-read", prompt: "inspect files", repo: "/repo" })
    const readRecord = await engine.governingRecord("s-read")
    assert.ok(readRecord)
    const budgetTool = createReadBudgetTool({ engine, limit: 1 })
    const ccAdapter = createClaudeCodeAdapter()
    const read1 = await runHook({
      adapter: ccAdapter,
      tools: [budgetTool],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "s-read",
        tool_name: "Read",
        tool_input: { file_path: "/repo/a.ts" },
      },
    })
    assert.equal(read1.answer, undefined)
    assertGateTelemetryFields(
      events.find((e) => e.event === READ_LIMIT_ALLOWED && e.fields?.reason === "within_read_limit"),
      {
        eventName: READ_LIMIT_ALLOWED,
        operation: "hook.read_limit",
        outcome: "allowed",
        reason: "within_read_limit",
        origin: "claude-code",
        workKey: readRecord.id,
      },
    )
    await runHook({
      adapter: ccAdapter,
      tools: [budgetTool],
      payload: {
        hook_event_name: "PostToolUse",
        session_id: "s-read",
        tool_name: "Read",
        tool_input: { file_path: "/repo/a.ts" },
        tool_response: { text: "ok" },
      },
    })

    const read2 = await runHook({
      adapter: ccAdapter,
      tools: [budgetTool],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "s-read",
        tool_name: "Read",
        tool_input: { file_path: "/repo/b.ts" },
      },
    })
    assert.match(JSON.stringify(read2.answer), /"permissionDecision":"deny"/)
    assertGateTelemetryFields(
      events.find((e) => e.event === READ_LIMIT_REFUSED),
      {
        eventName: READ_LIMIT_REFUSED,
        operation: "hook.read_limit",
        outcome: "refused",
        reason: "read_limit_exceeded",
        origin: "claude-code",
        workKey: readRecord.id,
      },
    )

    // Antigravity cannot carry attach: read 2 passes with reason no_confirmed_warning (never refused).
    await engine.recordPrompt({ session: "s-read-ag", prompt: "inspect files", repo: "/repo" })
    const agReadRecord = await engine.governingRecord("s-read-ag")
    assert.ok(agReadRecord)
    const agAdapter = createAntigravityAdapter()
    await runHook({
      adapter: agAdapter,
      tools: [budgetTool],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "s-read-ag",
        cwd: "/repo",
        toolCall: { id: "r1", name: "read_file", args: { Path: "/repo/a.ts" } },
      },
    })
    await runHook({
      adapter: agAdapter,
      tools: [budgetTool],
      payload: {
        hookEventName: "PostToolUse",
        conversationId: "s-read-ag",
        cwd: "/repo",
        toolCall: { id: "r1", name: "read_file", args: { Path: "/repo/a.ts" } },
        toolResult: { output: "ok" },
      },
    })
    const agRead2 = await runHook({
      adapter: agAdapter,
      tools: [budgetTool],
      payload: {
        hookEventName: "PreToolUse",
        conversationId: "s-read-ag",
        cwd: "/repo",
        toolCall: { id: "r2", name: "read_file", args: { Path: "/repo/b.ts" } },
      },
    })
    assert.equal(agRead2.answer, undefined)
    assertGateTelemetryFields(
      events.find((e) => e.event === READ_LIMIT_ALLOWED && e.fields?.reason === "no_confirmed_warning"),
      {
        eventName: READ_LIMIT_ALLOWED,
        operation: "hook.read_limit",
        outcome: "allowed",
        reason: "no_confirmed_warning",
        origin: "antigravity",
        workKey: agReadRecord.id,
      },
    )

    // Every emitted gate event has a distinct dedup_id.
    const gateEvents = events.filter((e) => e.event?.startsWith("rattorney.gate."))
    const dedupIds = gateEvents.map((e) => String(e.fields?.dedup_id))
    assert.equal(new Set(dedupIds).size, dedupIds.length)
  })
})

test("telemetry separates interactive, batch, audit, and test modes", () => {
  assert.equal(resolveTelemetryMode({ RATTORNEY_TELEMETRY_MODE: "interactive" }), "interactive")
  assert.equal(resolveTelemetryMode({ RATTORNEY_TELEMETRY_MODE: "batch" }), "batch")
  assert.equal(resolveTelemetryMode({ RATTORNEY_TELEMETRY_MODE: "audit" }), "audit")
  assert.equal(resolveTelemetryMode({ RATTORNEY_TELEMETRY_MODE: "test" }), "test")
  assert.equal(resolveTelemetryMode({ RATTORNEY_AUDIT: "1" }), "audit")
  assert.equal(resolveTelemetryMode({ RATTORNEY_BATCH: "true" }), "batch")
  assert.equal(resolveTelemetryMode({ TASKYBARA_RUN_ID: "run-42" }), "batch")
  assert.equal(resolveTelemetryMode({ NODE_ENV: "test" }), "test")
})

test("privacy: prompt text, command lines, tool outputs, credentials, and free-form notes never appear in telemetry", async () => {
  await withCapturedEvents(async (events) => {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    const tool = createSessionContractTool({
      engine,
      store,
      defaultCwd: "/repo",
      resolveFacts: () => ({
        repoRoot: "/repo",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git",
        branch: "main",
        isPrimaryCheckout: true,
      }),
      guardMode: () => "block",
      checkoutGuardMode: () => "block",
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    })

    const secretPrompt = "MY_SUPER_SECRET_PROMPT_TEXT_999"
    const synthApiKey = ["sk", "live", "synth", "99999"].join("-")
    const synthOriginKey = ["sk", "origin", "synth", "123456"].join("-")
    const synthPat = ["ghp", "synth1234567890abcdef"].join("_")
    const synthAuth = ["Bea", "rer ", synthApiKey].join("")
    const synthUrlCred = ["https://demo", ":synth", "@example.invalid/api"].join("")
    const secretCommand = `curl -H '${["Authori", "zation: "].join("")}${synthAuth}' ${synthUrlCred} > out.txt`
    const secretNote = "FREE_FORM_NOTE_WITH_SENSITIVE_DETAILS"

    await tool.handle({
      kind: "prompt",
      ide: "opencode",
      sessionId: "s-priv",
      prompt: secretPrompt,
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    await engine.recordReading({
      session: "s-priv",
      facts: secretNote,
      requests: [{ "requested-action": "run command", "expected-result": "ran" }],
    })
    await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-priv",
      tool: "bash",
      command: secretCommand,
    })

    // Direct call with dirty workKey and origin carrying credentials/free-form text.
    recordHookGateEvent({
      gate: "write_gate",
      outcome: "refused",
      reason: "no_record",
      origin: ["Bea", "rer ", synthOriginKey].join(""),
      workKey: synthPat,
      mode: "interactive",
    })
    recordHookGateEvent({
      gate: "write_gate",
      outcome: "refused",
      reason: "no_record",
      origin: "free form origin with spaces",
      workKey: "free form note\nwith newline",
      mode: "interactive",
    })

    const serialized = JSON.stringify(events)
    for (const forbidden of [
      secretPrompt,
      secretCommand,
      secretNote,
      synthApiKey,
      synthOriginKey,
      synthPat,
      synthUrlCred,
      "free form origin",
      "free form note",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `telemetry leaked forbidden string: ${forbidden}`)
    }

    const lastTwo = events.slice(-2)
    for (const evt of lastTwo) {
      assert.equal("origin" in (evt.fields ?? {}), false)
      assert.equal(evt.fields?.work_key, "[redacted]")
      assert.equal(evt.fields?.mode, "interactive")
    }
  })
})

test("fail-open: throwing logger never alters gate verdicts, throws, or mutates tasks/leases", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(store, work)

  const created = await work.createTask({ title: "Track lease immutability", project: "rattorney" })
  assert.ok(created.ok && created.value)
  const claimed = await work.claimTask({ taskId: created.value.id, sessionId: "s-failopen", leaseMs: 15 * 60_000 })
  assert.ok(claimed.ok && claimed.value?.claim)
  const leaseBefore = claimed.value.claim.leaseExpiresAt
  const updatedBefore = claimed.value.updatedAt

  const throwingLogger = {
    warn(): void {
      throw new Error("simulated logger write failure (warn)")
    },
    info(): void {
      throw new Error("simulated logger write failure (info)")
    },
    close(): void {},
  } as unknown as Logger

  setLogger(throwingLogger)
  try {
    const tool = createSessionContractTool({
      engine,
      store,
      defaultCwd: "/repo",
      resolveFacts: () => ({
        repoRoot: "/repo",
        repoCommon: "/repo/.git",
        gitDir: "/repo/.git",
        branch: "main",
        isPrimaryCheckout: true,
      }),
      guardMode: () => "block",
      checkoutGuardMode: () => "block",
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
    })

    // Refused write gate still refuses cleanly even when logger.warn throws.
    const refused = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-failopen",
      tool: "edit",
      path: "/repo/src/x.ts",
    })
    assert.equal(refused.length, 1)
    assert.equal(refused[0]?.kind, "refuse")

    // Allowed read budget still allows cleanly even when logger.info throws.
    await engine.recordPrompt({ session: "s-failopen", prompt: "inspect", repo: "/repo" })
    const budgetTool = createReadBudgetTool({ engine, limit: 1 })
    const allowedRead = await budgetTool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-failopen",
      tool: "read",
      path: "/repo/src/x.ts",
    })
    assert.deepEqual(allowedRead, [])
    const afterEvent = {
      kind: "tool.after" as const,
      ide: "opencode" as const,
      sessionId: "s-failopen",
      tool: "read",
      path: "/repo/src/x.ts",
      result: "ok",
    }
    const afterActions = await budgetTool.handle(afterEvent)
    assert.equal(afterActions[0]?.kind, "attach")
    await budgetTool.onHandoff?.({
      tool: budgetTool.id,
      ide: "opencode",
      event: afterEvent,
      actions: [{ index: 0, action: afterActions[0]!, status: "emitted", boundary: "result-mutation" }],
    })

    // Refused read budget still refuses cleanly even when logger.warn throws.
    const refusedRead = await budgetTool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId: "s-failopen",
      tool: "read",
      path: "/repo/src/y.ts",
    })
    assert.equal(refusedRead.length, 1)
    assert.equal(refusedRead[0]?.kind, "refuse")

    // Task and lease were never mutated or renewed by telemetry calls.
    const after = await store.getTask(created.value.id)
    assert.equal(after?.value.claim?.leaseExpiresAt, leaseBefore)
    assert.equal(after?.value.updatedAt, updatedBefore)
  } finally {
    closeLogger()
  }
})

test("gate telemetry events are suppressed from CLI stderr error-output sink", () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-gate-stderr-"))
  const stderrChunks: string[] = []
  const origWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stderr.write
  try {
    setLogger(createRattorneyLogger({ dir, env: {} }))
    recordHookGateEvent({
      gate: "write_gate",
      outcome: "refused",
      reason: "no_record",
      origin: "opencode",
      workKey: "session:s-stderr",
      mode: "test",
    })
    recordHookGateEvent({
      gate: "write_gate",
      outcome: "allowed",
      reason: "allowed",
      origin: "opencode",
      workKey: "session:s-stderr",
      mode: "test",
    })
    closeLogger()
    assert.equal(stderrChunks.join(""), "")
  } finally {
    process.stderr.write = origWrite
    rmSync(dir, { recursive: true, force: true })
  }
})
