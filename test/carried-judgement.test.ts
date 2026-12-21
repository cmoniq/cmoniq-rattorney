/**
 * Proves TST-RAT-126: the judgement-needed request that the governing message carries (SRQ-RAT-126).
 *
 * A request whose validation asks for the judgement of Simon is never accepted silently: the
 * next governing message carries it, every reading of that message names it, and a request of
 * that message is validated only once each carried request has a decision.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { RequestContractEngine } from "../src/core/engine.js"
import { MemoryStore } from "../src/store/memory.js"

const SESSION = "ses_carried"
const REQUEST = { "requested-action": "raise the timeout", "expected-result": "the timeout is 30s" }
const NEXT = { "requested-action": "fix the log line", "expected-result": "the log line names the session" }

/** Raise a request on the first message and validate it with the verdict that waits for Simon. */
async function raiseJudgementNeeded(engine: RequestContractEngine): Promise<string> {
  await engine.recordPrompt({ session: SESSION, prompt: "Raise the timeout.", origin: "user" })
  const read = await engine.recordReading({ session: SESSION, requests: [REQUEST] })
  const requestId = read.raisedIds![0]
  await engine.recordValidation({ session: SESSION, requestId, verdict: "judgement-needed", evidence: "done, Simon decides" })
  return requestId
}

async function decisionOf(store: MemoryStore, requestId: string) {
  const record = await store.findMessageByRequestId(requestId)
  return record?.requests.find((request) => request.id === requestId)?.decision
}

test("the governing message carries the undecided judgement-needed request and its reading names it", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const carried = await raiseJudgementNeeded(engine)

  const next = await engine.recordPrompt({ session: SESSION, prompt: "Fix the log line.", origin: "user" })
  assert.deepEqual(next.carried, [carried])

  const read = await engine.recordReading({ session: SESSION, requests: [NEXT] })
  assert.equal(read.ok, true, read.message)
  assert.match(read.message, new RegExp(carried))
  assert.equal(await decisionOf(store, carried), undefined, "the reading decides nothing on its own")
})

test("a request of the governing message is validated only once each carried request has a decision", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const carried = await raiseJudgementNeeded(engine)
  await engine.recordPrompt({ session: SESSION, prompt: "Fix the log line.", origin: "user" })
  const read = await engine.recordReading({ session: SESSION, requests: [NEXT] })
  const requestId = read.raisedIds![0]

  const refused = await engine.recordValidation({ session: SESSION, requestId, verdict: "completed", evidence: "fixed" })
  assert.equal(refused.ok, false)
  assert.match(refused.message, new RegExp(carried))
  assert.match(refused.message, /rattorney request close/)

  await engine.closeRequests({ requestIds: [carried], kind: "accepted", reason: "Simon accepted it" })
  const validated = await engine.recordValidation({ session: SESSION, requestId, verdict: "completed", evidence: "fixed" })
  assert.equal(validated.ok, true, validated.message)
})

test("a decision in the reading of the governing message settles the carried request", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const carried = await raiseJudgementNeeded(engine)
  await engine.recordPrompt({ session: SESSION, prompt: "Drop the timeout change, fix the log line.", origin: "user" })
  const read = await engine.recordReading({
    session: SESSION,
    requests: [NEXT],
    decisions: [{ request: carried, kind: "superseded" }],
  })

  assert.equal((await decisionOf(store, carried))?.kind, "superseded")
  const validated = await engine.recordValidation({ session: SESSION, requestId: read.raisedIds![0], verdict: "completed", evidence: "fixed" })
  assert.equal(validated.ok, true, validated.message)
})

test("a message with only a chat note hands the carried request on to the next governing message", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const carried = await raiseJudgementNeeded(engine)
  await engine.recordPrompt({ session: SESSION, prompt: "Thanks!", origin: "user" })
  const chat = await engine.recordReading({ session: SESSION, chat: "thanks" })
  assert.match(chat.message, new RegExp(carried))

  const third = await engine.recordPrompt({ session: SESSION, prompt: "Fix the log line.", origin: "user" })
  assert.deepEqual(third.carried, [carried])
})

test("a prompt of origin program carries nothing", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await raiseJudgementNeeded(engine)

  const program = await engine.recordPrompt({ session: SESSION, prompt: "wake up", origin: "program" })
  assert.equal(program.carried, undefined)
})
