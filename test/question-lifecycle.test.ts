import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, RequestContractEngine, STATE_WORKING } from "../src/index.js"
import { askedQuestionsOf } from "../src/core/questions.js"

/**
 * The lifecycle of a blocking question.
 *
 * A question is asked by the agent, it waits for the answer of Simon, and only the agent
 * resolves it: a reading that continues the request with the answer, or a decision about
 * the request (D25). Until then it stays open, it stays visible, and the request it belongs
 * to is not accepted automatically (D19).
 */

const blockingRequest = {
  "requested-action": "raise the timeout",
  "expected-result": "the timeout is 30s",
  ambiguity: { text: "which timeout", verdict: "blocking" as const },
}

test("an unclear point that the agent records as unimportant is accepted without a question", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_clear", prompt: "Raise the timeout." })
  const read = await engine.recordReading({
    session: "ses_clear",
    requests: [
      {
        "requested-action": "raise the timeout",
        "expected-result": "the timeout is 30s",
        ambiguity: { text: "which timeout", verdict: "unimportant" },
      },
    ],
  })
  assert.equal(read.ok, true)
  assert.equal(read.record?.state, STATE_WORKING)
  // No question waits for an answer, so the work is not held back.
  const gate = await engine.checkGate({ session: "ses_clear", tool: "write", input: { filePath: "/a.ts" } })
  assert.equal(gate.allowed, true)
})

test("a blocking question stays unresolved until the agent records the resolution", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_q", prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session: "ses_q", requests: [blockingRequest] })
  const requestId = read.raisedIds![0]
  await engine.recordQuestion({ session: "ses_q", requestId, question: "Which timeout?" })

  // Simon writes about something else: the message of Simon is not the resolution of the
  // question, so the question stays open.
  await engine.recordPrompt({ session: "ses_q", prompt: "Something else." })
  const before = await engine.viewSession("ses_q")
  assert.deepEqual(askedQuestionsOf(before[0].requests[0]).map((q) => q.question), ["Which timeout?"])
  assert.deepEqual(before[0].requests[0].awaiting, ["Which timeout?"])

  // The reading that continues the request with the answer is the resolution of the question.
  await engine.recordReading({
    session: "ses_q",
    requests: [
      {
        "requested-action": "do something else",
        "expected-result": "it is done",
        continues: requestId,
      },
    ],
    decisions: [{ request: requestId, kind: "superseded" }],
  })
  const after = await engine.viewSession("ses_q")
  assert.deepEqual(askedQuestionsOf(after[0].requests[0]).map((q) => q.question), ["Which timeout?"])
  assert.equal(after[0].requests[0].awaiting, undefined)
  assert.equal(after[0].requests[0].questions?.[0].resolution, "answered")
})

test("a request with a blocking question is not accepted automatically", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_x", prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session: "ses_x", requests: [blockingRequest] })
  const requestId = read.raisedIds![0]
  await engine.recordQuestion({ session: "ses_x", requestId, question: "Which timeout?" })

  // The reading of an unrelated message: the request with the open question is not accepted.
  await engine.recordPrompt({ session: "ses_x", prompt: "Something else." })
  await engine.recordReading({
    session: "ses_x",
    requests: [{ "requested-action": "something else", "expected-result": "it is done" }],
  })
  const records = await engine.viewSession("ses_x")
  assert.equal(records[0].requests[0].decision, undefined)
  assert.equal(records[0].requests[0].state, "open")
})

test("the list of open requests shows the question that waits for an answer", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_o", prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session: "ses_o", requests: [blockingRequest] })
  const requestId = read.raisedIds![0]
  await engine.recordQuestion({ session: "ses_o", requestId, question: "Which timeout?" })

  const open = await engine.viewOpen("ses_o")
  const entry = open.find((item) => item.id === requestId)
  assert.ok(entry, "the request with the open question stays in the list of open requests")
  assert.deepEqual(entry!.awaiting, ["Which timeout?"])
  assert.deepEqual(entry!.asked, ["Which timeout?"])
})

test("an open question of another session does not block the writes of this one", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  // Another session waits for the answer of its question.
  await engine.recordPrompt({ session: "ses_wait", prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session: "ses_wait", requests: [blockingRequest] })
  await engine.recordQuestion({
    session: "ses_wait",
    requestId: read.raisedIds![0],
    question: "Which timeout?",
  })

  // This session has a request of its own, on record and without an open question.
  await engine.recordPrompt({ session: "ses_work", prompt: "Add feature.txt." })
  const own = await engine.recordReading({
    session: "ses_work",
    requests: [{ "requested-action": "add feature.txt", "expected-result": "feature.txt exists" }],
  })
  assert.equal(own.ok, true)

  const gate = await engine.checkGate({ session: "ses_work", tool: "write", input: { filePath: "/a.ts" } })
  assert.equal(gate.allowed, true)
})

test("the questions of a request stay in the order they were asked", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_order", prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session: "ses_order", requests: [blockingRequest] })
  const requestId = read.raisedIds![0]

  await engine.recordQuestion({ session: "ses_order", requestId, question: "Which timeout?" })
  await engine.recordQuestion({ session: "ses_order", requestId, question: "And which retries?" })

  const records = await engine.viewSession("ses_order")
  const asked = askedQuestionsOf(records[0].requests[0])
  assert.deepEqual(asked.map((q) => q.question), ["Which timeout?", "And which retries?"])
  // The open questions are the ones that wait for an answer, in the same order.
  assert.deepEqual(records[0].requests[0].awaiting, ["Which timeout?", "And which retries?"])
})

test("a request with an unasked blocking ambiguity is not auto-accepted as unmentioned by a later reading", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_unasked_block", prompt: "Raise the timeout." })
  const first = await engine.recordReading({ session: "ses_unasked_block", requests: [blockingRequest] })
  assert.equal(first.ok, true)
  const firstId = first.raisedIds![0]

  // Note: clarify_request was NOT called; a later message arrives and does not mention firstId.
  await engine.recordPrompt({ session: "ses_unasked_block", prompt: "Check logs too." })
  const second = await engine.recordReading({
    session: "ses_unasked_block",
    requests: [{ "requested-action": "check logs", "expected-result": "logs checked" }],
  })
  assert.equal(second.ok, true)

  const records = await engine.viewSession("ses_unasked_block")
  assert.equal(records[0].requests[0].id, firstId)
  assert.equal(records[0].requests[0].decision, undefined)
  assert.equal(records[0].requests[0].state, "open")
})
