import assert from "node:assert/strict"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import type { LocalLiveSessionsSnapshot } from "@cmoniq/cmoniq-ide-adapter"
import {
  buildOpenRequestTriageViews,
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  parseNoReplyDefault,
  RequestContractEngine,
  startRattorneyUiServer,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import type { LiveRequestsResponse } from "../src/ui/requests-model.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

/**
 * Opt-in passive dead-man switch (`onNoReply`) on `judgement-needed` and blocking-question
 * requests (`SRQ-RAT-217`, Decision 3A, plus `SRQ-RAT-209` `SAFE TO CLOSE` reply guidance).
 *
 * Proves TST-RAT-217.
 */

const T0_ISO = "2026-12-28T10:00:00.000Z"
const T0_MS = Date.parse(T0_ISO)
const HOUR_MS = 60 * 60_000

function makeMcpDeps(store: MemoryStore, session: string, env: NodeJS.ProcessEnv = {}): RattorneyMcpDeps {
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: session,
    env: { RATTORNEY_CONTRACT_PUBLISH: "off", ...env },
    warn: () => {},
  }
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
  const result = res.result as { isError?: boolean; content?: Array<{ text?: string }> }
  return { isError: result.isError === true, text: result.content?.[0]?.text ?? "" }
}

function makeLiveSnapshot(
  bySessionId: LocalLiveSessionsSnapshot["bySessionId"],
  nowIso: string,
): LocalLiveSessionsSnapshot {
  return {
    inspectedAt: nowIso,
    wmctrlAvailable: true,
    availability: {
      opencode: { binaryAvailable: true, daemonReachable: true },
      "claude-code": { binaryAvailable: true },
      antigravity: { binaryAvailable: true },
      codex: { binaryAvailable: true },
    },
    sessions: Object.values(bySessionId),
    bySessionId,
  }
}

describe("SRQ-RAT-217 opt-in passive no-reply default (Decision 3A, WF-RAT-05)", () => {
  it("validates strict onNoReply allowlist, refuses completed verdicts and invalid shapes across CLI and MCP", async () => {
    // Boundary & malformed inputs
    assert.equal(parseNoReplyDefault(null, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault([], T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "ok", extra: 1 }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "dropped", reason: "ok" }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "   " }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "x".repeat(241) }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "bad\0byte" }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "ok", onSessionEnd: "yes" }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "ok", afterHours: 0 }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "ok", afterHours: 721 }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "ok", afterHours: 1.5 }, T0_ISO).ok, false)
    assert.equal(parseNoReplyDefault({ kind: "accepted", reason: "ok", onSessionEnd: false }, T0_ISO).ok, false)

    // Valid boundaries (default onSessionEnd=true, afterHours 1 and 720, reason length 240)
    const okMin = parseNoReplyDefault({ kind: "accepted", reason: "  Keep defaults  ", afterHours: 1 }, T0_ISO)
    assert.equal(okMin.ok, true)
    if (okMin.ok) {
      assert.equal(okMin.value.reason, "Keep defaults")
      assert.equal(okMin.value.onSessionEnd, true)
      assert.equal(okMin.value.afterHours, 1)
    }
    const okMax = parseNoReplyDefault(
      { kind: "superseded", reason: "r".repeat(240), onSessionEnd: false, afterHours: 720 },
      T0_ISO,
    )
    assert.equal(okMax.ok, true)

    // Engine, CLI, and MCP refuse onNoReply on completed validations and conflicting batch entries
    const store = new MemoryStore()
    await store.init()
    const engine = new RequestContractEngine(store)
    const session = "ses-nr-validate"
    await engine.recordPrompt({ session, prompt: "Ship feature" })
    const readRes = await engine.recordReading({
      session,
      requests: [{ title: "Ship it", "requested-action": "Implement", "expected-result": "Passes tests" }],
    })
    const reqId = readRes.raisedIds![0]!
    const deps = makeMcpDeps(store, session)

    const mcpCompleted = await callMcp(deps, "validate_request", {
      session,
      request: reqId,
      verdict: "completed",
      evidence: "Passed",
      onNoReply: { kind: "accepted", reason: "Not allowed on completed" },
    })
    assert.equal(mcpCompleted.isError, true)
    assert.match(mcpCompleted.text, /only allowed when verdict is "judgement-needed"/)

    const cliCompleted = await runCliCapture(
      [
        "request",
        "validation",
        "--session",
        session,
        "--request",
        reqId,
        "--verdict",
        "completed",
        "--evidence",
        "Passed",
        "--on-no-reply",
        JSON.stringify({ kind: "accepted", reason: "Not allowed" }),
      ],
      store,
    )
    assert.equal(cliCompleted.code, 1)
    assert.match((parseMarkedJson(cliCompleted.out) as { message: string }).message, /only allowed when verdict is "judgement-needed"/)

    const cliBadJson = await runCliCapture(
      [
        "request",
        "validation",
        "--session",
        session,
        "--request",
        reqId,
        "--verdict",
        "judgement-needed",
        "--on-no-reply",
        "{broken",
      ],
      store,
    )
    assert.equal(cliBadJson.code, 2)

    const mcpConflictingBatch = await callMcp(deps, "validate_request", {
      session,
      validations: [
        { request: reqId, verdict: "judgement-needed", evidence: "A", onNoReply: { kind: "accepted", reason: "One" } },
        { request: reqId, verdict: "judgement-needed", evidence: "B", onNoReply: { kind: "superseded", reason: "Two" } },
      ],
    })
    assert.equal(mcpConflictingBatch.isError, true)
    assert.match(mcpConflictingBatch.text, /onNoReply/)
  })

  it("emits SAFE TO CLOSE when every open judgement/question carries onNoReply and keeps ACTION REQUIRED when any lacks one (SRQ-RAT-209)", async () => {
    const store = new MemoryStore()
    await store.init()
    const engine = new RequestContractEngine(store)
    const session = "ses-nr-reply"
    const deps = makeMcpDeps(store, session)

    // Single judgement-needed WITH onNoReply -> SAFE TO CLOSE
    await engine.recordPrompt({ session, prompt: "Review defaults" })
    const r1 = await engine.recordReading({
      session,
      requests: [{ title: "Review defaults", "requested-action": "Propose defaults", "expected-result": "Defaults proposed" }],
    })
    const v1 = await callMcp(deps, "validate_request", {
      session,
      request: r1.raisedIds![0]!,
      verdict: "judgement-needed",
      evidence: "Proposal ready",
      onNoReply: { kind: "accepted", reason: "Keep proposed defaults", afterHours: 24 },
    })
    assert.equal(v1.isError, false)
    assert.match(v1.text, /SAFE TO CLOSE — no reply defaults to accepted on session close or 24h idle \(Keep proposed defaults\)/)
    assert.doesNotMatch(v1.text, /ACTION REQUIRED/)

    // Clarify question WITH onNoReply via CLI -> SAFE TO CLOSE
    const sessionQ = "ses-nr-reply-q"
    await engine.recordPrompt({ session: sessionQ, prompt: "Add optional flag" })
    const rq = await engine.recordReading({
      session: sessionQ,
      requests: [{ title: "Add optional flag", "requested-action": "Add flag", "expected-result": "Flag works" }],
    })
    const cliClarify = await runCliCapture(
      [
        "request",
        "clarify",
        "--session",
        sessionQ,
        "--request",
        rq.raisedIds![0]!,
        "--question",
        "Keep default name?",
        "--on-no-reply",
        JSON.stringify({ kind: "superseded", reason: "No reply means leave current name", onSessionEnd: true }),
      ],
      store,
    )
    assert.equal(cliClarify.code, 0, cliClarify.err)
    const clarifyMsg = (parseMarkedJson(cliClarify.out) as { message: string }).message
    assert.match(clarifyMsg, /SAFE TO CLOSE — no reply defaults to superseded on session close/)
    assert.doesNotMatch(clarifyMsg, /ACTION REQUIRED/)

    // Mixed: one judgement WITH onNoReply, one WITHOUT -> stays ACTION REQUIRED
    const sessionMixed = "ses-nr-mixed"
    const depsMixed = makeMcpDeps(store, sessionMixed)
    await engine.recordPrompt({ session: sessionMixed, prompt: "Two decisions" })
    const rm = await engine.recordReading({
      session: sessionMixed,
      requests: [
        { title: "Optional polish", "requested-action": "Polish", "expected-result": "Polished" },
        { title: "Breaking choice", "requested-action": "Choose schema", "expected-result": "Schema chosen" },
      ],
    })
    const vm = await callMcp(depsMixed, "validate_request", {
      session: sessionMixed,
      validations: [
        {
          request: rm.raisedIds![0]!,
          verdict: "judgement-needed",
          evidence: "Ready",
          onNoReply: { kind: "accepted", reason: "Keep polish" },
        },
        { request: rm.raisedIds![1]!, verdict: "judgement-needed", evidence: "Needs explicit pick" },
      ],
    })
    assert.equal(vm.isError, false)
    assert.match(vm.text, /ACTION REQUIRED — do not close yet/)
    assert.doesNotMatch(vm.text, /SAFE TO CLOSE/)
  })

  it("concludes onSessionEnd defaults passively on real session.end while preserving them on Antigravity NO_TOOL_CALL", async () => {
    const store = new MemoryStore()
    await store.init()
    const engine = new RequestContractEngine(store)
    const session = "ses-nr-end"
    await engine.recordPrompt({ session, prompt: "Draft changes" })
    const r = await engine.recordReading({
      session,
      requests: [
        { title: "Auto-accept on close", "requested-action": "Draft A", "expected-result": "Draft A ready" },
        { title: "Idle-only default", "requested-action": "Draft B", "expected-result": "Draft B ready" },
        { title: "Explicit judgement", "requested-action": "Draft C", "expected-result": "Draft C ready" },
      ],
    })
    await engine.recordValidation({
      session,
      requestId: r.raisedIds![0]!,
      verdict: "judgement-needed",
      evidence: "Draft A ready",
      onNoReply: { kind: "accepted", reason: "Closing means done", onSessionEnd: true },
    })
    await engine.recordQuestion({
      session,
      requestId: r.raisedIds![1]!,
      question: "Want extra?",
      onNoReply: { kind: "superseded", reason: "Idle-only", onSessionEnd: false, afterHours: 24 },
    })
    await engine.recordValidation({
      session,
      requestId: r.raisedIds![2]!,
      verdict: "judgement-needed",
      evidence: "Needs explicit choice",
    })

    const tool = createSessionContractTool({ engine, store })

    // Antigravity per-turn Stop (NO_TOOL_CALL) must NOT conclude onSessionEnd defaults
    await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: session, reason: "NO_TOOL_CALL" })
    const openAfterTurn = await engine.viewOpen(session)
    assert.equal(openAfterTurn.length, 3)

    // Real session close (e.g. Claude Code SessionEnd) expires ONLY onSessionEnd=true request
    await tool.handle({ kind: "session.end", ide: "claude-code", sessionId: session, reason: "exit" })
    const openAfterClose = await engine.viewOpen(session)
    assert.deepEqual(
      openAfterClose.map((o) => o.id),
      [r.raisedIds![1]!, r.raisedIds![2]!],
    )
    const saved = (await engine.viewSession(session))[0]!
    const autoClosed = saved.requests.find((req) => req.id === r.raisedIds![0]!)!
    assert.equal(autoClosed.state, "accepted")
    assert.equal(autoClosed.decision?.kind, "accepted")
    assert.equal(autoClosed.decision?.reason, "Closing means done")
    assert.equal(autoClosed.decision?.trigger, "session-end")
  })

  it("lazily expires afterHours defaults while not busy, blocks expiry when busy, and surfaces one-time passive next-prompt notices", async (t) => {
    const actDir = mkdtempSync(join(tmpdir(), "rat-nr-activity-"))
    t.after(() => rmSync(actDir, { recursive: true, force: true }))

    const store = new MemoryStore()
    await store.init()
    const engine = new RequestContractEngine(store)
    const session = "ses-nr-idle"

    await engine.recordPrompt({ session, prompt: "Propose plan", ide: "opencode", when: new Date(T0_MS) })
    const r = await engine.recordReading({
      session,
      requests: [{ title: "Propose plan", "requested-action": "Write plan", "expected-result": "Plan drafted" }],
    })
    const reqId = r.raisedIds![0]!
    await engine.recordValidation({
      session,
      requestId: reqId,
      verdict: "judgement-needed",
      evidence: "Plan ready",
      onNoReply: { kind: "accepted", reason: "No reply for 12h means stand down", onSessionEnd: false, afterHours: 12 },
    })

    // Rewrite timestamps back to T0 so armedAt/updatedAt sit at T0
    const rec = (await engine.viewSession(session))[0]!
    rec.updatedAt = T0_ISO
    rec.requests[0]!.noReplyDefault = { ...rec.requests[0]!.noReplyDefault!, armedAt: T0_ISO }
    await store.putMessage(rec)

    // 1. Before 12h -> still open
    const before12h = await engine.viewOpen(session, {
      nowMs: T0_MS + 11 * HOUR_MS,
      readSessionIdleMs: () => 11 * HOUR_MS,
      isSessionBusy: () => false,
    })
    assert.equal(before12h.length, 1)
    assert.equal(before12h[0]?.noReplyDefault?.afterHours, 12)

    // 2. Past 12h while session is actively BUSY -> blocked from expiring (Decision 3A)
    const busySnapshot = makeLiveSnapshot(
      {
        [session]: {
          ide: "opencode",
          sessionId: session,
          running: true,
          status: "busy",
          canFocus: true,
          canMessage: true,
        },
      },
      new Date(T0_MS + 13 * HOUR_MS).toISOString(),
    )
    const whileBusy = await engine.viewOpen(session, {
      nowMs: T0_MS + 13 * HOUR_MS,
      readSessionIdleMs: () => 13 * HOUR_MS,
      liveSnapshot: busySnapshot,
    })
    assert.equal(whileBusy.length, 1)

    // 3. Past 12h while session is IDLE (even if running) -> lazily expires cleanly
    const idleSnapshot = makeLiveSnapshot(
      {
        [session]: {
          ide: "opencode",
          sessionId: session,
          running: true,
          status: "idle",
          canFocus: true,
          canMessage: true,
        },
      },
      new Date(T0_MS + 13 * HOUR_MS).toISOString(),
    )
    const triageAfter = await buildOpenRequestTriageViews(store, session, {
      now: () => T0_MS + 13 * HOUR_MS,
      readSessionIdleMs: () => 13 * HOUR_MS,
      inspectLiveSessions: async () => idleSnapshot,
    })
    assert.equal(triageAfter.length, 0)
    const expiredReq = (await engine.viewSession(session))[0]!.requests[0]!
    assert.equal(expiredReq.state, "accepted")
    assert.equal(expiredReq.decision?.trigger, "idle-timeout")
    assert.equal(expiredReq.decision?.reason, "No reply for 12h means stand down")

    // 4. Developer returns on next prompt -> passive one-time notice via prompt hook AND *Settled from earlier:*
    const tool = createSessionContractTool({ engine, store, activityStateDir: actDir })
    const actions1 = await tool.handle({
      kind: "prompt",
      ide: "antigravity",
      sessionId: session,
      origin: "user",
      prompt: "New unrelated request",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    const say1 = actions1.filter((a) => a.kind === "say").map((a) => a.text).join("\n")
    assert.match(say1, /Earlier request\(s\) auto-concluded via no-reply default/)
    assert.match(say1, /Propose plan.*accepted.*idle timeout: No reply for 12h means stand down/)

    // Returning turn does NOT carry the expired judgement-needed request under SRQ-RAT-126
    const currentMsg = (await engine.governingRecord(session))!
    assert.equal(currentMsg.carried, undefined)

    // Reply checklist names it once with `, no-reply default`
    const deps = makeMcpDeps(store, session)
    const r2 = await callMcp(deps, "read_request", {
      session,
      requests: [{ title: "Follow-up task", "requested-action": "Do follow-up", "expected-result": "Done" }],
    })
    assert.equal(r2.isError, false)
    const nextReqId = (await engine.governingRecord(session))!.requests[0]!.id
    const v2 = await callMcp(deps, "validate_request", {
      session,
      request: nextReqId,
      verdict: "completed",
      evidence: "Done",
    })
    assert.equal(v2.isError, false)
    assert.match(v2.text, /\*Settled from earlier:\* \*\*Propose plan\*\* \(accepted, no-reply default\)/)

    // Third prompt does NOT repeat the already-noticed passive expiry
    const actions2 = await tool.handle({
      kind: "prompt",
      ide: "antigravity",
      sessionId: session,
      origin: "user",
      prompt: "Another turn",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    assert.doesNotMatch(actions2.filter((a) => a.kind === "say").map((a) => a.text).join("\n"), /auto-concluded/)
  })

  it("measures pre-touch idle age before keepSignOfLife on returning prompt and expires in GET /api/requests", async (t) => {
    const actDir = mkdtempSync(join(tmpdir(), "rat-nr-pretouch-"))
    t.after(() => rmSync(actDir, { recursive: true, force: true }))

    const store = new MemoryStore()
    await store.init()
    const engine = new RequestContractEngine(store)
    const session = "ses-nr-pretouch"
    const oldMs = Date.now() - 26 * HOUR_MS
    const oldIso = new Date(oldMs).toISOString()

    await engine.recordPrompt({ session, prompt: "Check config", ide: "claude-code", when: new Date(oldMs) })
    const r = await engine.recordReading({
      session,
      requests: [{ title: "Check config", "requested-action": "Inspect", "expected-result": "Inspected" }],
    })
    await engine.recordQuestion({
      session,
      requestId: r.raisedIds![0]!,
      question: "Keep old value?",
      onNoReply: { kind: "superseded", reason: "No reply for 24h", afterHours: 24 },
    })
    const rec = (await engine.viewSession(session))[0]!
    rec.updatedAt = oldIso
    rec.requests[0]!.noReplyDefault = { ...rec.requests[0]!.noReplyDefault!, armedAt: oldIso }
    await store.putMessage(rec)

    // Seed old session-activity mtime (26h ago) — keepSignOfLife will touch it to now during prompt handling!
    const actFile = join(actDir, `${session}.alive`)
    writeFileSync(actFile, oldIso, "utf8")
    utimesSync(actFile, new Date(oldMs), new Date(oldMs))

    const tool = createSessionContractTool({ engine, store, activityStateDir: actDir })
    const actions = await tool.handle({
      kind: "prompt",
      ide: "claude-code",
      sessionId: session,
      origin: "user",
      prompt: "Back next day",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    assert.match(
      actions.filter((a) => a.kind === "say").map((a) => a.text).join("\n"),
      /Check config.*superseded.*idle timeout/,
    )
    const expiredReq = (await engine.viewSession(session))[0]!.requests[0]!
    assert.equal(expiredReq.state, "superseded")
    assert.equal(expiredReq.questions?.[0]?.resolution, "dropped")

    // Verify GET /api/requests exposes armed noReplyDefault read-only before expiry and expires lazily once due
    const uiStore = new MemoryStore()
    await uiStore.init()
    const uiEngine = new RequestContractEngine(uiStore)
    let fakeNowMs = T0_MS + 2 * HOUR_MS
    await uiEngine.recordPrompt({ session: "ses-ui-nr", prompt: "UI armed check", ide: "opencode", when: new Date(T0_MS) })
    const ur = await uiEngine.recordReading({
      session: "ses-ui-nr",
      requests: [{ title: "UI armed check", "requested-action": "Check", "expected-result": "Checked" }],
    })
    await uiEngine.recordValidation({
      session: "ses-ui-nr",
      requestId: ur.raisedIds![0]!,
      verdict: "judgement-needed",
      evidence: "Ready",
      onNoReply: { kind: "accepted", reason: "UI default", afterHours: 24 },
    })
    const uiRec = (await uiEngine.viewSession("ses-ui-nr"))[0]!
    uiRec.updatedAt = T0_ISO
    uiRec.requests[0]!.noReplyDefault = { ...uiRec.requests[0]!.noReplyDefault!, armedAt: T0_ISO }
    await uiStore.putMessage(uiRec)

    const server = await startRattorneyUiServer({ store: uiStore, host: "127.0.0.1", port: 0, now: () => fakeNowMs })
    try {
      const beforeRes = (await (await fetch(`${server.url}api/requests`)).json()) as LiveRequestsResponse
      assert.equal(beforeRes.requests.length, 1)
      assert.equal(beforeRes.requests[0]?.noReplyDefault?.kind, "accepted")
      assert.equal(beforeRes.requests[0]?.noReplyDefault?.afterHours, 24)

      // Advance clock past 24h -> GET /api/requests lazily concludes it cleanly
      fakeNowMs = T0_MS + 25 * HOUR_MS
      const afterRes = (await (await fetch(`${server.url}api/requests`)).json()) as LiveRequestsResponse
      assert.equal(afterRes.requests.length, 0)
    } finally {
      await server.close()
    }
  })
})
