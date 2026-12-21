import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, RequestContractEngine } from "../src/index.js"
import { REQUEST_OPEN, REQUEST_UNCONFIRMED } from "../src/core/states.js"

/** An engine whose session carries one open request, and the id of that request. */
async function engineWithOpenRequest(): Promise<{
  engine: RequestContractEngine
  store: MemoryStore
  requestId: string
}> {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses_explicit", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_explicit",
    facts: "The work is described.",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })
  assert.equal(read.ok, true)
  return { engine, store, requestId: read.raisedIds![0] }
}

test("a value the caller gave is written as it was given, and only an absent value stays out", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const given = await engine.recordPrompt({ session: "ses_given", prompt: "Do the work.", repo: "" })
  assert.equal(given.repo, "")
  const absent = await engine.recordPrompt({ session: "ses_absent", prompt: "Do the work." })
  assert.equal(absent.repo, undefined)
})

test("the reason of a close is the one the caller gave; without one it is the default", async () => {
  const { engine, store, requestId } = await engineWithOpenRequest()
  await engine.closeRequests({ requestIds: [requestId], kind: "accepted", reason: "" })
  const withEmptyReason = await store.findMessageByRequestId(requestId)
  assert.equal(withEmptyReason?.requests[0].decision?.reason, "")

  const other = await engineWithOpenRequest()
  await other.engine.closeRequests({ requestIds: [other.requestId], kind: "accepted" })
  const withoutReason = await other.store.findMessageByRequestId(other.requestId)
  assert.equal(withoutReason?.requests[0].decision?.reason, "closed")
})

test("a turn that ended without a text has no response, and its requests become unconfirmed", async () => {
  const { engine, store, requestId } = await engineWithOpenRequest()
  const response = await engine.recordResponse({ session: "ses_explicit", response: "   " })
  assert.equal(response, undefined)
  const before = await store.findMessageByRequestId(requestId)
  assert.equal(before?.response, undefined)

  await engine.markUnconfirmed("ses_explicit")
  const after = await store.findMessageByRequestId(requestId)
  assert.equal(after?.requests[0].state, REQUEST_UNCONFIRMED)
})

test("a record that holds a response has an answer, even an empty one", async () => {
  const { engine, store, requestId } = await engineWithOpenRequest()
  const record = await store.findMessageByRequestId(requestId)
  await store.putMessage({ ...record!, response: "" })

  await engine.markUnconfirmed("ses_explicit")
  const after = await store.findMessageByRequestId(requestId)
  assert.equal(after?.requests[0].state, REQUEST_OPEN)
})
