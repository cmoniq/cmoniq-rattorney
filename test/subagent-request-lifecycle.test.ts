import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { createSessionContractTool, MemoryStore, RequestContractEngine } from "../src/index.js"

/**
 * Subagent request-lifecycle reliability tests across all four IDE adapters
 * (Antigravity, OpenCode, Claude Code, Codex) proving `SRQ-RAT-227` (`t-094eae`).
 */

const QUIET_LOGGER = {
  warn: () => {},
  info: () => {},
  debug: () => {},
  error: () => {},
  outcomeLine: () => ({ set: () => {}, end: () => {} }),
} as unknown as Logger

let syntheticPromptTick = 0
function nextSyntheticDate(): Date {
  syntheticPromptTick += 1
  return new Date(Date.UTC(2026, 11, 27, 19, 13, 20, syntheticPromptTick * 100))
}

function makeIsolatedEnv(dir: string): NodeJS.ProcessEnv {
  return {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    RATTORNEY_CONTRACT_PUBLISH: "off",
  }
}

function fireHook(adapter: Adapter, tool: Tool, dir: string, payload: unknown) {
  return runHook({ adapter, tools: [tool], logger: QUIET_LOGGER, env: makeIsolatedEnv(dir), payload })
}

async function openRequest(
  engine: RequestContractEngine,
  session: string,
  ide: "antigravity" | "opencode" | "claude-code" | "codex",
  title: string,
  options: { origin?: "user" | "program"; fields?: Record<string, unknown> } = {},
): Promise<string> {
  await engine.recordPrompt({
    session,
    prompt: `Task for ${session}`,
    origin: options.origin ?? "user",
    ide,
    when: nextSyntheticDate(),
    ...(options.fields ? { fields: options.fields } : {}),
  })
  const reading = await engine.recordReading({
    session,
    requests: [{ title, "requested-action": `Perform ${title}`, "expected-result": `${title} verified` }],
  })
  assert.equal(reading.ok, true)
  return reading.raisedIds![0]!
}

describe("SRQ-RAT-227: subagent sessions must not leave unvalidated open requests", () => {
  it("Antigravity read-only subagent prompt suppresses contract publication and standalone cue and leaves no open request", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-subagent-ag-ro-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const transcript = join(dir, "subagent.jsonl")
    writeFileSync(transcript, JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Static docs audit" }) + "\n")

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const published: string[] = []
    const tool = createSessionContractTool({
      engine,
      store,
      standaloneContractCue: true,
      resolveCheckout: async () => ({ dir, repoRoot: dir }),
      publishContract: async (_ide, sid) => { published.push(sid) },
    })
    const parentId = "5ac4869a-9860-4f49-9fbd-5a1dddfe74ee"
    const childId = "ac229b04-922a-48de-a521-f9ed55b51761"

    const res = await fireHook(createAntigravityAdapter(), tool, dir, {
      hookEventName: "PreInvocation",
      conversationId: childId,
      rootConversationId: parentId,
      invocationNum: 0,
      initialNumSteps: 1,
      lastUserInput: "Static docs audit. When you are done, call the finish tool with your result.",
      cwd: dir,
      modelName: "gemini-4-neon-xhigh",
      transcriptPath: transcript,
    })

    assert.equal(res.stdout, "", "standalone cue must not be emitted to a subagent session")
    assert.deepEqual(published, [], "contract state must not be published for a subagent prompt")
    const records = await engine.viewSession(childId)
    assert.equal(records.length, 1)
    assert.equal(records[0]!.origin, "program")
    assert.equal(records[0]!.fields?.parentSessionId, parentId)
    assert.deepEqual(await engine.viewOpen(childId), [])
  })

  it("Antigravity workflow subagent that opens a request and exits via finish tool concludes it as superseded and drops open questions without touching parent or live sibling", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-subagent-ag-finish-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const published: string[] = []
    const tool = createSessionContractTool({
      engine,
      store,
      standaloneContractCue: true,
      resolveCheckout: async () => ({ dir, repoRoot: dir }),
      publishContract: async (_ide, sid) => { published.push(sid) },
    })
    const adapter = createAntigravityAdapter()
    const parentId = "5ac4869a-9860-4f49-9fbd-5a1dddfe74ee"
    const childA = "ac229b04-922a-48de-a521-f9ed55b51761"
    const childB = "6c8575a2-ff17-4ca9-b776-e95241e4695c"

    const parentReqId = await openRequest(engine, parentId, "antigravity", "Parent consolidated audit", {
      fields: { ideDetails: { rootConversationId: parentId } },
    })
    const siblingReqId = await openRequest(engine, childB, "antigravity", "Sibling slice", {
      origin: "program",
      fields: { parentSessionId: parentId, ideDetails: { rootConversationId: parentId } },
    })

    // Defense-in-depth: legacy-shaped Antigravity PromptEvent (origin "user" with ideDetails.rootConversationId).
    const cueActions = await tool.handle({
      kind: "prompt",
      ide: "antigravity",
      sessionId: childA,
      prompt: "Audit docs alignment",
      origin: "user",
      marks: ["transcript:USER_INPUT"],
      cwd: dir,
      ideDetails: { rootConversationId: parentId },
      sources: {},
    })
    assert.deepEqual(cueActions, [])
    assert.deepEqual(published, [])

    const childReading = await engine.recordReading({
      session: childA,
      requests: [{ title: "Docs slice", "requested-action": "Audit docs", "expected-result": "JSON findings" }],
    })
    assert.equal(childReading.ok, true)
    const clarified = await engine.recordQuestion({
      session: childA,
      requestId: childReading.raisedIds![0]!,
      question: "Include archived docs?",
    })
    assert.equal(clarified.ok, true)
    assert.equal(clarified.record?.session, childA)

    await fireHook(adapter, tool, dir, {
      hookEventName: "PostToolUse",
      conversationId: childA,
      rootConversationId: parentId,
      cwd: dir,
      toolCall: { id: "call-finish-1", name: "finish", args: { result: '{"findings":[]}' } },
      result: "finished",
    })

    assert.deepEqual(await engine.viewOpen(childA), [])
    const childReq = (await engine.viewSession(childA))[0]!.requests[0]!
    assert.equal(childReq.state, "superseded")
    assert.equal(childReq.decision?.kind, "superseded")
    assert.match(childReq.decision?.reason ?? "", /finish tool/)
    assert.match(childReq.decision?.reason ?? "", new RegExp(parentId))
    assert.equal(childReq.awaiting, undefined)
    assert.equal(childReq.questions?.[0]?.resolution, "dropped")
    assert.deepEqual(published, [childA])

    // Subsequent Antigravity Stop (NO_TOOL_CALL) on childA is an idempotent no-op.
    await fireHook(adapter, tool, dir, {
      hookEventName: "Stop",
      conversationId: childA,
      rootConversationId: parentId,
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    })
    assert.deepEqual(await engine.viewOpen(childA), [])

    // Live parent and live sibling subagent B requests remain completely untouched.
    const parentOpen = await engine.viewOpen(parentId)
    assert.equal(parentOpen.length, 1)
    assert.equal(parentOpen[0]!.id, parentReqId)
    const siblingOpen = await engine.viewOpen(childB)
    assert.equal(siblingOpen.length, 1)
    assert.equal(siblingOpen[0]!.id, siblingReqId)
  })

  it("Antigravity invoke_subagent plain-text exit (Stop NO_TOOL_CALL) concludes child request while top-level Stop NO_TOOL_CALL keeps live session open", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-subagent-ag-stop-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const tool = createSessionContractTool({ engine, store, resolveCheckout: async () => ({ dir, repoRoot: dir }) })
    const adapter = createAntigravityAdapter()
    const parentId = "root-antigravity-session"
    const childId = "child-antigravity-research"

    const parentReqId = await openRequest(engine, parentId, "antigravity", "Top-level feature work", {
      fields: { ideDetails: { rootConversationId: parentId } },
    })

    // Top-level session calling `finish` or hitting per-turn Stop NO_TOOL_CALL stays open.
    await fireHook(adapter, tool, dir, {
      hookEventName: "PostToolUse",
      conversationId: parentId,
      rootConversationId: parentId,
      cwd: dir,
      toolCall: { id: "call-1", name: "finish", args: {} },
      result: "ok",
    })
    await fireHook(adapter, tool, dir, {
      hookEventName: "Stop",
      conversationId: parentId,
      rootConversationId: parentId,
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    })
    const parentAfterStop = await engine.viewOpen(parentId)
    assert.equal(parentAfterStop.length, 1)
    assert.equal(parentAfterStop[0]!.id, parentReqId)

    // Confirmed child subagent stops with NO_TOOL_CALL (no finish tool).
    await openRequest(engine, childId, "antigravity", "Research slice", {
      origin: "program",
      fields: { parentSessionId: parentId },
    })
    await fireHook(adapter, tool, dir, {
      hookEventName: "Stop",
      conversationId: childId,
      rootConversationId: parentId,
      cwd: dir,
      terminationReason: "NO_TOOL_CALL",
    })

    assert.deepEqual(await engine.viewOpen(childId), [])
    const childReq = (await engine.viewSession(childId))[0]!.requests[0]!
    assert.equal(childReq.decision?.kind, "superseded")
    assert.match(childReq.decision?.reason ?? "", /session ended/)
    assert.match(childReq.decision?.reason ?? "", new RegExp(parentId))
    assert.equal((await engine.viewOpen(parentId)).length, 1)
  })

  it("OpenCode child session (parentID) suppresses prompt cue and concludes on session.idle without compliance auto-repair or touching parent", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-subagent-oc-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const repairPrompts: string[] = []
    const published: string[] = []
    const tool = createSessionContractTool({
      engine,
      store,
      standaloneContractCue: true,
      resolveCheckout: async () => ({ dir, repoRoot: dir }),
      publishContract: async (_ide, sid) => { published.push(sid) },
    })
    const host: ToolHost = {
      ide: "opencode",
      resolveSessionDirectory: async () => dir,
      listMcpServers: async () => [],
      readSessionMessages: async () => [{ role: "assistant", text: "Done." }],
      sendProgramPrompt: async ({ sessionId }) => { repairPrompts.push(sessionId) },
    }
    tool.attach?.(host)

    const adapter = createOpenCodeAdapter({}, { cwd: dir })
    const parentId = "ses_parent_oc"
    const childId = "ses_child_oc"
    const parentReqId = await openRequest(engine, parentId, "opencode", "Parent OpenCode task")

    await fireHook(adapter, tool, dir, {
      kind: "session.created",
      payload: { sessionID: childId, parentID: parentId, location: { directory: dir } },
    })
    await fireHook(adapter, tool, dir, {
      kind: "prompt",
      payload: { sessionID: childId, messageID: "msg_1", prompt: { text: "Check module exports", files: [] } },
    })
    assert.deepEqual(published, [])

    const childReading = await engine.recordReading({
      session: childId,
      requests: [{ title: "Child helper", "requested-action": "Check exports", "expected-result": "List returned" }],
    })
    assert.equal(childReading.ok, true)

    await fireHook(adapter, tool, dir, { kind: "session.idle", payload: { sessionID: childId } })

    assert.deepEqual(await engine.viewOpen(childId), [])
    assert.deepEqual(repairPrompts, [])
    const childReq = (await engine.viewSession(childId))[0]!.requests[0]!
    assert.equal(childReq.decision?.kind, "superseded")
    assert.match(childReq.decision?.reason ?? "", new RegExp(parentId))
    const parentOpen = await engine.viewOpen(parentId)
    assert.equal(parentOpen.length, 1)
    assert.equal(parentOpen[0]!.id, parentReqId)
  })

  it("Claude Code and Codex SubagentStart/SubagentStop observations never touch the live parent session's open request", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rat-subagent-cc-codex-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const tool = createSessionContractTool({ engine, store, resolveCheckout: async () => ({ dir, repoRoot: dir }) })

    const cases = [
      { ide: "claude-code" as const, adapter: createClaudeCodeAdapter(), sessionId: "3788c885-5431-44b3-b632-6abbea31cdbc", title: "Claude parent work" },
      { ide: "codex" as const, adapter: createCodexAdapter({}), sessionId: "01a275ff-43a0-70f3-9e63-170b2dd6d804", title: "Codex parent work" },
    ]
    for (const c of cases) {
      const reqId = await openRequest(engine, c.sessionId, c.ide, c.title)
      for (const hookEvent of ["SubagentStart", "SubagentStop"] as const) {
        await fireHook(c.adapter, tool, dir, {
          session_id: c.sessionId,
          transcript_path: join(dir, `${c.ide}.jsonl`),
          cwd: dir,
          hook_event_name: hookEvent,
          agent_id: `agent_${c.ide}`,
          agent_type: "explore",
        })
      }
      const open = await engine.viewOpen(c.sessionId)
      assert.equal(open.length, 1)
      assert.equal(open[0]!.id, reqId)
      assert.equal(open[0]!.state, "open")
    }
  })

  it("preserves an explicitly validated judgement-needed request on a subagent session", async () => {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const parentId = "parent-judgement-session"
    const childId = "child-judgement-session"
    const reqId = await openRequest(engine, childId, "antigravity", "Migration check", {
      origin: "program",
      fields: { parentSessionId: parentId },
    })
    const validated = await engine.recordValidation({
      session: childId,
      requestId: reqId,
      verdict: "judgement-needed",
      evidence: "Found two valid schema choices",
    })
    assert.equal(validated.ok, true)

    const concluded = await engine.concludeSubagentOpenRequests({ session: childId, parentSessionId: parentId, trigger: "session-end" })
    assert.deepEqual(concluded, [])
    const open = await engine.viewOpen(childId)
    assert.equal(open.length, 1)
    assert.equal(open[0]!.id, reqId)
    assert.equal(open[0]!.judgementNeeded, true)
  })
})
