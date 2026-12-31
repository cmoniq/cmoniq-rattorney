import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  createAntigravityAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpenCodeAdapter,
  runHook,
  type Adapter,
  type Logger,
  type Tool,
  type ToolHost,
} from "@cmoniq/cmoniq-ide-adapter"
import {
  createSessionContractTool,
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { statusForWorkRefusal } from "../src/adapters/http-route-helpers.js"

/**
 * Task-close unvalidated-request guard and permanent session-end fallback tests across
 * Claude Code, Codex, Antigravity, and OpenCode proving `SRQ-RAT-228` and `SRQ-RAT-209` (`t-a1097c`).
 */

const QUIET_LOGGER = {
  warn: () => {},
  info: () => {},
  debug: () => {},
  error: () => {},
  outcomeLine: () => ({ set: () => {}, end: () => {} }),
} as unknown as Logger

let syntheticTick = 0
function nextDate(): Date {
  syntheticTick += 1
  return new Date(Date.UTC(2026, 11, 27, 17, 30, 56, syntheticTick * 100))
}

function isolatedEnv(dir: string): NodeJS.ProcessEnv {
  return {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    RATTORNEY_CONTRACT_PUBLISH: "off",
  }
}

function fireHook(adapter: Adapter, tool: Tool, dir: string, payload: unknown) {
  return runHook({ adapter, tools: [tool], logger: QUIET_LOGGER, env: isolatedEnv(dir), payload })
}

async function callMcp(
  deps: RattorneyMcpDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  const result = res.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
  return {
    isError: result?.isError === true,
    text: (result?.content ?? []).map((c) => c.text ?? "").join("\n"),
  }
}

describe("SRQ-RAT-228: task-close unvalidated-request guard (WF-RAT-06)", () => {
  it("refuses closing a task as completed when the calling session has an open unvalidated task-linked request (full id, short id, or requestIds) and allows after validation", async () => {
    const store = new MemoryStore()
    const session = "bb8666b6-1896-4ab0-81ee-c25abfe8e121"
    const otherSession = "sibling-live-session"
    const work = new WorkEngine(store, undefined, {
      staleTaskRequestDeps: {
        inspectLiveSessions: async () => ({
          inspectedAt: new Date().toISOString(),
          wmctrlAvailable: true,
          availability: {
            opencode: { binaryAvailable: true, daemonReachable: true },
            "claude-code": { binaryAvailable: true },
            antigravity: { binaryAvailable: true },
            codex: { binaryAvailable: true },
          },
          bySessionId: {
            [otherSession]: {
              sessionId: otherSession,
              ide: "claude-code",
              running: true,
              status: "idle",
              canFocus: false,
              canMessage: false,
            },
          },
          sessions: [],
        }),
      },
    })
    const engine = new RequestContractEngine(store, work)

    const created = await work.createTask({
      project: "rattorney",
      title: "Reconcile contracts",
      verification: [{ check: "Tests pass" }],
    })
    assert.equal(created.ok, true)
    const taskId = created.value!.id
    const shortId = deriveShortTaskId(taskId)
    assert.equal((await work.claimTask({ taskId, sessionId: session })).ok, true)
    assert.equal((await work.updateVerification({ taskId, index: 1, status: "passed", sessionId: session })).ok, true)

    // Replay observed bb8666b6 case: calling session stores short task ID on its open unvalidated request.
    await engine.recordPrompt({ session, prompt: `Work on ${shortId}`, origin: "user", ide: "antigravity", when: nextDate() })
    const reading = await engine.recordReading({
      session,
      requests: [{ title: "Reconcile task", "requested-action": "Do work", "expected-result": "Checks pass", taskId: shortId }],
    })
    assert.equal(reading.ok, true)
    const reqId = reading.raisedIds![0]!

    // Another session also has an open request on the same task — must not interfere when checking `session`.
    await engine.recordPrompt({ session: otherSession, prompt: "Also checking", origin: "user", ide: "claude-code", when: nextDate() })
    await engine.recordReading({
      session: otherSession,
      requests: [{ title: "Other session", "requested-action": "Inspect", "expected-result": "Notes", taskId }],
    })

    // 1. Engine refuses completed close without force.
    const refused = await work.closeTask({ taskId, resolution: "completed", sessionId: session })
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, "unvalidated-request")
    assert.equal(statusForWorkRefusal(refused.reason), 409)
    assert.match(refused.detail ?? "", new RegExp(reqId))
    assert.match(refused.detail ?? "", /validate_request/)

    // 2. MCP close_task refuses identically.
    const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: session, env: { RATTORNEY_CONTRACT_PUBLISH: "off" }, warn: () => {} }
    const mcpRefused = await callMcp(mcpDeps, "close_task", { id: taskId, resolution: "completed", session })
    assert.equal(mcpRefused.isError, true)
    assert.match(mcpRefused.text, new RegExp(reqId))
    assert.match(mcpRefused.text, /validate_request/)

    // Task stays ongoing after refusal.
    assert.equal((await work.getTask(taskId))?.status, "ongoing")

    // 3. After calling session validates its request, close_task succeeds (even though otherSession still has an open request).
    assert.equal((await engine.recordValidation({ session, requestId: reqId, verdict: "completed", evidence: "All checks passed" })).ok, true)
    const closed = await callMcp(mcpDeps, "close_task", { id: taskId, resolution: "completed", session })
    assert.equal(closed.isError, false)
    assert.equal((await work.getTask(taskId))?.status, "resolved")
    // Sibling session's open request was never touched by closeTask.
    assert.equal((await engine.viewOpen(otherSession)).length, 1)
  })

  it("refuses via task.requestIds back-link even without reading.taskId, and allows force=true or non-completed resolutions", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)
    const session = "ses-close-force"

    const taskA = (await work.createTask({ project: "rattorney", title: "Task A" })).value!
    const taskB = (await work.createTask({ project: "rattorney", title: "Task B" })).value!
    assert.equal((await work.claimTask({ taskId: taskA.id, sessionId: session })).ok, true)
    await engine.recordPrompt({ session, prompt: "Work on A and B", origin: "user", ide: "codex", when: nextDate() })
    const r = await engine.recordReading({
      session,
      requests: [
        { title: "Req A", "requested-action": "Do A", "expected-result": "A done", taskId: null },
        { title: "Req B", "requested-action": "Do B", "expected-result": "B done", taskId: taskB.id },
      ],
    })
    assert.equal(r.ok, true)
    // Link Req A only via task.requestIds.
    await work.updateTask(taskA.id, { requestIds: [r.raisedIds![0]!] }, { sessionId: session })

    const refusedA = await work.closeTask({ taskId: taskA.id, resolution: "completed", sessionId: session })
    assert.equal(refusedA.ok, false)
    assert.equal(refusedA.reason, "unvalidated-request")

    // force=true overrides the guard cleanly.
    const forcedA = await work.closeTask({ taskId: taskA.id, resolution: "completed", sessionId: session, force: true })
    assert.equal(forcedA.ok, true)
    assert.equal(forcedA.value?.status, "resolved")

    // Non-completed resolution (`superseded`) is never blocked.
    const supersededB = await work.closeTask({ taskId: taskB.id, resolution: "superseded", sessionId: session })
    assert.equal(supersededB.ok, true)
    assert.equal(supersededB.value?.status, "superseded")
  })
})

describe("SRQ-RAT-228: permanent session.end fallback without sendProgramPrompt across all four IDEs", () => {
  it("concludes unvalidated non-question requests on Claude Code and Codex SessionEnd while preserving open questions, validated judgements, tasks, and sibling sessions, and surfaces one-time passive notice on resume (SRQ-RAT-209)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-unval-end-cc-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)
    const tool = createSessionContractTool({ engine, store, resolveCheckout: async () => ({ dir, repoRoot: dir }) })

    const openTask = (await work.createTask({ project: "rattorney", title: "Must stay open" })).value!
    const ccSession = "ses-cc-unvalidated"
    const siblingSession = "ses-sibling-live"

    await engine.recordPrompt({ session: siblingSession, prompt: "Sibling task", origin: "user", ide: "claude-code", when: nextDate() })
    await engine.recordReading({
      session: siblingSession,
      requests: [{ title: "Live sibling", "requested-action": "Keep working", "expected-result": "Done" }],
    })

    await engine.recordPrompt({ session: ccSession, prompt: "Three items", origin: "user", ide: "claude-code", when: nextDate() })
    const r = await engine.recordReading({
      session: ccSession,
      requests: [
        { title: "Unvalidated work", "requested-action": "Do work", "expected-result": "Work done", taskId: openTask.id },
        { title: "Waiting question", "requested-action": "Clarify X", "expected-result": "X clarified" },
        { title: "Waiting judgement", "requested-action": "Propose Y", "expected-result": "Y judged" },
      ],
    })
    assert.equal(r.ok, true)
    await engine.recordQuestion({ session: ccSession, requestId: r.raisedIds![1]!, question: "Which option for X?" })
    await engine.recordValidation({ session: ccSession, requestId: r.raisedIds![2]!, verdict: "judgement-needed", evidence: "Two options" })

    await fireHook(createClaudeCodeAdapter(), tool, dir, {
      session_id: ccSession,
      hook_event_name: "SessionEnd",
      reason: "exit",
      cwd: dir,
      transcript_path: join(dir, "cc.jsonl"),
    })

    // Only the unvalidated non-question request was concluded as superseded; question & judgement stay open.
    const remainingOpen = await engine.viewOpen(ccSession)
    assert.deepEqual(remainingOpen.map((item) => item.id), [r.raisedIds![1]!, r.raisedIds![2]!])
    const saved = (await engine.viewSession(ccSession))[0]!
    const concluded = saved.requests[0]!
    assert.equal(concluded.state, "superseded")
    assert.equal(concluded.decision?.kind, "superseded")
    assert.equal(concluded.decision?.trigger, "session-end-unvalidated")
    assert.match(concluded.decision?.reason ?? "", /claude-code/)
    assert.match(concluded.decision?.reason ?? "", /exit/)

    // Linked task and live sibling session remain completely untouched.
    assert.equal((await work.getTask(openTask.id))?.status, "open")
    assert.equal((await engine.viewOpen(siblingSession)).length, 1)

    // Resumed Claude Code session receives a one-time passive notice on the next prompt and surfaces it in SRQ-RAT-209 reply contents.
    const resume = await fireHook(createClaudeCodeAdapter(), tool, dir, {
      session_id: ccSession,
      hook_event_name: "UserPromptSubmit",
      prompt: "Continue where we left off",
      prompt_id: "p-resume-1",
      cwd: dir,
      transcript_path: join(dir, "cc.jsonl"),
    })
    assert.match(resume.stdout, /Unvalidated work/)
    assert.match(resume.stdout, /ended without validation/)

    // Second prompt after notice was consumed stays silent about the already-noticed conclusion.
    const secondPrompt = await fireHook(createClaudeCodeAdapter(), tool, dir, {
      session_id: ccSession,
      hook_event_name: "UserPromptSubmit",
      prompt: "Another message",
      prompt_id: "p-resume-2",
      cwd: dir,
      transcript_path: join(dir, "cc.jsonl"),
    })
    assert.doesNotMatch(secondPrompt.stdout, /ended without validation/)

    // Codex SessionEnd concludes its own open unvalidated request identically.
    const codexSession = "ses-codex-unvalidated"
    await engine.recordPrompt({ session: codexSession, prompt: "Codex work", origin: "user", ide: "codex", when: nextDate() })
    await engine.recordReading({
      session: codexSession,
      requests: [{ title: "Codex slice", "requested-action": "Edit code", "expected-result": "Tests pass" }],
    })
    await fireHook(createCodexAdapter({}), tool, dir, {
      session_id: codexSession,
      hook_event_name: "SessionEnd",
      reason: "exit",
      cwd: dir,
      transcript_path: join(dir, "codex.jsonl"),
    })
    assert.deepEqual(await engine.viewOpen(codexSession), [])
    const codexReq = (await engine.viewSession(codexSession))[0]!.requests[0]!
    assert.equal(codexReq.decision?.kind, "superseded")
    assert.equal(codexReq.decision?.trigger, "session-end-unvalidated")
    assert.match(codexReq.decision?.reason ?? "", /codex/)
  })

  it("preserves live Antigravity per-turn Stop (NO_TOOL_CALL) and concludes on Antigravity permanent Stop", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-unval-end-ag-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const tool = createSessionContractTool({ engine, store, resolveCheckout: async () => ({ dir, repoRoot: dir }) })
    const adapter = createAntigravityAdapter()
    const session = "ses-ag-live"

    await engine.recordPrompt({
      session,
      prompt: "Build feature",
      origin: "user",
      ide: "antigravity",
      when: nextDate(),
      fields: { ideDetails: { rootConversationId: session } },
    })
    const reading = await engine.recordReading({
      session,
      requests: [{ title: "Feature work", "requested-action": "Implement", "expected-result": "Verified" }],
    })
    assert.equal(reading.ok, true)

    // Per-turn Stop NO_TOOL_CALL must NEVER conclude a live session's open request.
    await fireHook(adapter, tool, dir, {
      hookEventName: "Stop",
      conversationId: session,
      rootConversationId: session,
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    })
    const afterTurn = await engine.viewOpen(session)
    assert.equal(afterTurn.length, 1)
    assert.equal(afterTurn[0]!.id, reading.raisedIds![0]!)

    // Permanent Antigravity Stop (`USER_CANCEL`) concludes the unvalidated request cleanly.
    await fireHook(adapter, tool, dir, {
      hookEventName: "Stop",
      conversationId: session,
      rootConversationId: session,
      cwd: dir,
      terminationReason: "USER_CANCEL",
    })
    assert.deepEqual(await engine.viewOpen(session), [])
    const req = (await engine.viewSession(session))[0]!.requests[0]!
    assert.equal(req.decision?.kind, "superseded")
    assert.equal(req.decision?.trigger, "session-end-unvalidated")
    assert.match(req.decision?.reason ?? "", /antigravity/)
    assert.match(req.decision?.reason ?? "", /USER_CANCEL/)
  })

  it("preserves OpenCode session.idle (running 1-shot repair when sendProgramPrompt exists) and concludes on OpenCode session.deleted without sendProgramPrompt", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-unval-end-oc-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const toolWithoutRepair = createSessionContractTool({ engine, store, resolveCheckout: async () => ({ dir, repoRoot: dir }) })
    const adapter = createOpenCodeAdapter({}, { cwd: dir })

    // 1. OpenCode session.idle without sendProgramPrompt keeps live idle session's open request intact.
    const sesIdle = "ses_oc_idle"
    await engine.recordPrompt({ session: sesIdle, prompt: "Work", origin: "user", ide: "opencode", when: nextDate() })
    await engine.recordReading({
      session: sesIdle,
      requests: [{ title: "Idle work", "requested-action": "Do work", "expected-result": "Done" }],
    })
    await fireHook(adapter, toolWithoutRepair, dir, { kind: "session.idle", payload: { sessionID: sesIdle } })
    assert.equal((await engine.viewOpen(sesIdle)).length, 1)

    // 2. OpenCode session.deleted without sendProgramPrompt concludes the unvalidated request.
    await toolWithoutRepair.handle({ kind: "session.end", ide: "opencode", sessionId: sesIdle, reason: "deleted" })
    assert.deepEqual(await engine.viewOpen(sesIdle), [])
    const deletedReq = (await engine.viewSession(sesIdle))[0]!.requests[0]!
    assert.equal(deletedReq.decision?.kind, "superseded")
    assert.equal(deletedReq.decision?.trigger, "session-end-unvalidated")
    assert.match(deletedReq.decision?.reason ?? "", /deleted/)

    // 3. OpenCode session.idle WITH sendProgramPrompt triggers 1-shot compliance auto-repair instead of concluding.
    const sesRepair = "ses_oc_repair"
    const repairs: string[] = []
    const toolWithRepair = createSessionContractTool({ engine, store, resolveCheckout: async () => ({ dir, repoRoot: dir }) })
    const repairHost: ToolHost = {
      ide: "opencode",
      resolveSessionDirectory: async () => dir,
      listMcpServers: async () => [],
      readSessionMessages: async () => [{ role: "assistant", text: "Finished the work." }],
      sendProgramPrompt: async ({ sessionId }) => { repairs.push(sessionId) },
    }
    toolWithRepair.attach?.(repairHost)
    await engine.recordPrompt({ session: sesRepair, prompt: "Fix bug", origin: "user", ide: "opencode", when: nextDate() })
    await engine.recordReading({
      session: sesRepair,
      requests: [{ title: "Bug fix", "requested-action": "Fix it", "expected-result": "Fixed" }],
    })
    await fireHook(adapter, toolWithRepair, dir, { kind: "session.idle", payload: { sessionID: sesRepair } })
    assert.deepEqual(repairs, [sesRepair])
    assert.equal((await engine.viewOpen(sesRepair)).length, 1)
  })
})
