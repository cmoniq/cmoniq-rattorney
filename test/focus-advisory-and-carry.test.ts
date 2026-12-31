import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createLogger, type LogEvent, type LogSink } from "@cmoniq/cmoniq-logging"
import { readFocus, writeFocus } from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  extractCarriedProjectTargets,
  handleRattorneyMcpRequest,
  type JsonRpcResponse,
  MemoryStore,
  type RattorneyMcpDeps,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import { runLockedFocusWork } from "../src/adapters/mcp-focus-work.js"
import { readTaskFocusLock } from "../src/core/task-focus.js"
import { FOCUS_ADVISED, FOCUS_REFUSED } from "../src/logging/events.js"
import { closeLogger, setLogger } from "../src/logging/logger.js"
import { publishCatalog } from "./seed-focus-catalog.js"

function makeHarness(t: test.TestContext, session: string) {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-focus-carry-"))
  const cwd = mkdtempSync(join(tmpdir(), "rattorney-focus-carry-cwd-"))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })
  const machine = publishCatalog(
    dir,
    ["target:demo-workspace", "target:other-app", "domain:general-development", "domain:requirements-engineering", "skill:implement-features", "skill:req-house-style"],
    {
      "audit-srq": ["domain:requirements-engineering", "skill:req-house-style"],
      "batch-implement": ["domain:general-development", "skill:implement-features"],
    },
  )
  const env: NodeJS.ProcessEnv = { ...process.env, ...machine, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const published: Array<{ session: string; abilities: readonly string[]; unloaded?: boolean }> = []
  const work = new WorkEngine(store, undefined, {
    env,
    publishFocus: (s, f) => {
      published.push({ session: s, abilities: f.abilities, unloaded: f.unloaded })
    },
  })
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: cwd,
    focusEnv: env,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })
  const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: session, env, warn: () => {} }
  return { env, engine, work, hook, mcpDeps, published }
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>, id = 1): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse | null
  const result = res?.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ""
}

async function withCapturedEvents(fn: (events: LogEvent[]) => Promise<void>): Promise<void> {
  const events: LogEvent[] = []
  const sink: LogSink = {
    name: "focus-advisory-capture",
    minLevel: "DEBUG",
    write(event: LogEvent): void {
      events.push(event)
    },
  }
  setLogger(createLogger({ name: "rattorney", console: false, file: false, level: "DEBUG", sinks: [sink] }))
  try {
    await fn(events)
  } finally {
    closeLogger()
  }
}

test("SRQ-RAT-175: extractCarriedProjectTargets carries valid non-conflicting targets and drops conflicting or stale ones", () => {
  const catalog = ["target:demo-workspace", "target:other-app", "domain:general-development"]
  assert.deepEqual(
    extractCarriedProjectTargets(["target:demo-workspace", "domain:general-development"], catalog, "rattorney"),
    ["target:demo-workspace"],
    "monorepo sub-project without dedicated target carries valid workspace handbook",
  )
  assert.deepEqual(
    extractCarriedProjectTargets(["target:demo-workspace", "target:other-app"], catalog, "other-app"),
    ["target:other-app"],
    "task matching a dedicated catalog target narrows to that matching target",
  )
  assert.deepEqual(
    extractCarriedProjectTargets(["target:demo-workspace"], catalog, "other-app"),
    [],
    "conflicting dedicated catalog target drops unrelated prior project handbook",
  )
  assert.deepEqual(
    extractCarriedProjectTargets(["target:stale-removed", "domain:general-development"], catalog, "rattorney"),
    [],
    "stale targets absent from catalog are never carried",
  )
})

test("SRQ-RAT-175 + SRQ-RAT-182: non-taskFocus claim carries safe project context, unloads on conflict/absence, while taskFocus lock stays hard-enforced", async (t) => {
  const session = "ses-task-carry-interop"
  const { env, engine, work, hook, mcpDeps, published } = makeHarness(t, session)
  await withCapturedEvents(async (events) => {
    await engine.recordPrompt({ session, prompt: "Work on task" })
    const rec = await engine.recordReading({
      session,
      requests: [{ title: "Task work", "requested-action": "Do task", "expected-result": "Done" }],
    })
    const openId = rec.raisedIds![0]

    // 1. Safe non-taskFocus claim (sub-project without conflicting catalog target) carries valid target:* and drops craft/skills.
    writeFocus(
      session,
      { requests: [openId], abilities: ["target:demo-workspace", "domain:general-development", "skill:implement-features"], setAt: 1, toolCalls: 0 },
      env,
    )
    const safePlainTask = await work.createTask({ title: "Safe plain task", project: "rattorney" })
    assert.ok(safePlainTask.ok && safePlainTask.value)
    await work.claimTask({ taskId: safePlainTask.value.id, sessionId: session })
    assert.deepEqual(readFocus(session, env)?.abilities, ["target:demo-workspace"])
    assert.deepEqual(readFocus(session, env)?.requests, [openId])
    assert.deepEqual(published.at(-1)?.abilities, ["target:demo-workspace"])
    assert.equal(published.at(-1)?.unloaded, undefined)
    assert.deepEqual(
      await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/x.ts" }),
      [],
      "carried valid project context keeps edits silent without advisory or refusal",
    )

    // 2. Conflicting project claim (catalog defines target:other-app) unloads unrelated target:demo-workspace and emits one-time FOCUS_ADVISED.
    const conflictTask = await work.createTask({ title: "Other app task", project: "other-app" })
    assert.ok(conflictTask.ok && conflictTask.value)
    await work.claimTask({ taskId: conflictTask.value.id, sessionId: session })
    assert.equal(readFocus(session, env), undefined)
    assert.equal(published.at(-1)?.unloaded, true)

    const advisedConflict = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/x.ts" })
    assert.equal(advisedConflict[0]?.kind, "say")
    assert.equal(events.filter((e) => e.event === FOCUS_ADVISED).length, 1)
    assert.equal(events.some((e) => e.event === FOCUS_REFUSED), false)

    // 3. Prior focus with no target:* at all also unloads on plain task claim.
    writeFocus(session, { requests: [openId], abilities: ["domain:general-development"], setAt: 1, toolCalls: 0 }, env)
    const plainTask = await work.createTask({ title: "Plain task", project: "rattorney" })
    assert.ok(plainTask.ok && plainTask.value)
    await work.claimTask({ taskId: plainTask.value.id, sessionId: session })
    assert.equal(readFocus(session, env), undefined)
    assert.equal(published.at(-1)?.unloaded, true)

    // 4. Active SRQ-RAT-182 taskFocus lock remains fresh on writes and hard-refuses dropping mandatory abilities (logging FOCUS_REFUSED).
    const focusTask = await work.createTask({
      title: "Focused task",
      project: "rattorney",
      taskFocus: [{ label: "Audit", profile: "audit-srq" }],
    })
    assert.ok(focusTask.ok && focusTask.value)
    await work.claimTask({ taskId: focusTask.value.id, sessionId: session })
    assert.ok(readTaskFocusLock(session, env))
    assert.deepEqual(await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: session, tool: "edit_file", path: "src/x.ts" }), [])

    const noneDenied = runLockedFocusWork({ none: true }, { session, env })
    assert.equal(noneDenied.ok, false)
    assert.match(noneDenied.text, /cannot drop mandatory abilities/)

    await engine.recordPrompt({ session, prompt: "Follow-up on focused task" })
    const dropOut = await callMcp(mcpDeps, "read_request", {
      session,
      focus: { abilities: ["domain:general-development"] },
      requests: [{ title: "Continue", "requested-action": "Continue audit", "expected-result": "Audited" }],
    }, 3)
    assert.match(dropOut, /cannot drop mandatory abilities/)
    assert.ok(events.some((e) => e.event === FOCUS_REFUSED))

    const okOut = await callMcp(mcpDeps, "read_request", {
      session,
      requests: [{ title: "Continue", "requested-action": "Continue audit", "expected-result": "Audited" }],
    }, 4)
    assert.doesNotMatch(okOut, /Focus reminder:/)
  })
})
