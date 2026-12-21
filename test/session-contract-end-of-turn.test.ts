/**
 * End-of-turn tests for the IDE-agnostic session contract tool (`t-081f3b`).
 *
 * Proves all three end-of-turn behaviours through `ide-adapter` (`ToolHost` + `session.end`):
 * 1. The final answer of a turn reaches the request contract (`recordResponse`).
 * 2. An unanswered turn is marked as unanswered (`markUnconfirmed`).
 * 3. Compliance auto-repair reaches the agent as a prompt of the program (`origin: "program"`),
 *    never as a prompt of the user, and fires at most once per record.
 */

import assert from "node:assert/strict"
import test from "node:test"
import {
  createOpenCodeToolHost,
  translateOpenCodePayload,
} from "@cmoniq/cmoniq-ide-adapter"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"

const SAMPLE_REQUEST = {
  "requested-action": "Fix the login bug",
  "expected-result": "Login succeeds with valid credentials",
}

test("session.end records the final assistant answer on the request contract", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store })

  const messages: unknown[] = []
  tool.attach?.(
    createOpenCodeToolHost(
      {
        session: {
          context: async () => messages,
        },
      },
      process.cwd(),
    ),
  )

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_reply",
    prompt: "fix login",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await engine.recordReading({ session: "ses_reply", requests: [SAMPLE_REQUEST] })
  assert.equal(reading.ok, true)
  const reqId = reading.record!.requests[0].id
  await engine.recordValidation({
    session: "ses_reply",
    requestId: reqId,
    verdict: "completed",
    expectedResult: SAMPLE_REQUEST["expected-result"],
    evidence: "login test passed",
  })

  const reply = "**Requests in this message**\n- Fixed login.\n\n### tl;dr\nDone."
  messages.push({ type: "assistant", text: reply })

  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_reply", reason: "idle" })

  const record = await engine.currentRecord("ses_reply")
  assert.equal(record?.response, reply)
})

test("session.end marks an unanswered turn as unconfirmed (both OpenCode and hook-per-process IDEs)", async () => {
  for (const ide of ["opencode", "claude-code", "antigravity", "codex"] as const) {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    const tool = createSessionContractTool({ engine, store })
    if (ide === "opencode") {
      tool.attach?.(
        createOpenCodeToolHost(
          { session: { context: async () => [] } },
          process.cwd(),
        ),
      )
    }

    const sessionId = `ses_unanswered_${ide}`
    await tool.handle({
      kind: "prompt",
      ide,
      sessionId,
      prompt: "do something",
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    await engine.recordReading({ session: sessionId, requests: [SAMPLE_REQUEST] })

    await tool.handle({ kind: "session.end", ide, sessionId, reason: "idle" })

    const record = await engine.currentRecord(sessionId)
    assert.equal(record?.requests[0]?.state, "unconfirmed", `${ide}: unanswered turn is marked unconfirmed`)
  }
})

test("session.end sends 1-shot compliance auto-repair as a program prompt, not a user prompt", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({ engine, store })

  const sent: Array<{ sessionID: string; text: string; metadata?: Record<string, unknown> }> = []
  const messages: unknown[] = []
  tool.attach?.(
    createOpenCodeToolHost(
      {
        session: {
          context: async () => messages,
          synthetic: async (input) => {
            sent.push(input)
          },
        },
      },
      process.cwd(),
    ),
  )

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_repair",
    prompt: "fix login",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const reading = await engine.recordReading({ session: "ses_repair", requests: [SAMPLE_REQUEST] })
  assert.equal(reading.ok, true)
  const governingBefore = await engine.governingRecord("ses_repair")

  // Agent replies without calling validate_request and without the opening header.
  messages.push({ type: "assistant", text: "All done!" })
  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_repair", reason: "idle" })

  assert.equal(sent.length, 1, "1-shot compliance repair prompt is sent")
  assert.equal(sent[0].sessionID, "ses_repair")
  assert.equal(sent[0].metadata?.origin, "program", "repair prompt carries origin=program")
  assert.match(sent[0].text, /validate_request/)
  assert.match(sent[0].text, /\*\*Requests in this message\*\*/)

  // Feed the sent synthetic prompt back through ide-adapter translation and sessionContractTool:
  // it must be classified as a program prompt and leave the governing record untouched.
  const translated = translateOpenCodePayload({
    kind: "prompt",
    payload: {
      sessionID: sent[0].sessionID,
      prompt: { text: sent[0].text },
      metadata: sent[0].metadata,
    },
  })
  assert.equal(translated.ok, true)
  assert.equal(translated.event?.kind, "prompt")
  if (translated.ok && translated.event?.kind === "prompt") {
    assert.equal(translated.event.origin, "program")
    await tool.handle(translated.event)
  }

  const governingAfter = await engine.governingRecord("ses_repair")
  assert.equal(governingAfter?.id, governingBefore?.id, "program repair prompt does not open a new governing turn")

  // A second session.end on the same record must NOT send a second repair prompt.
  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_repair", reason: "idle" })
  assert.equal(sent.length, 1, "compliance repair is strictly 1-shot per record")
})
