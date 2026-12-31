import test from "node:test"
import assert from "node:assert/strict"
import { buildContractState, createSessionContractTool, handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, type RattorneyMcpDeps, readingPlan, RequestContractEngine, STATE_COMPLETE, STATE_SUPERSEDED, STATE_WORKING, WorkEngine } from "../src/index.js"
import { askedQuestionsOf } from "../src/core/questions.js"
import { parseMarkedJson } from "./work-cli-helpers.js"

// --- question-lifecycle.test.ts ---
{
/**
 * The lifecycle of a blocking question.
 *
 * A question is asked by the agent, it waits for the answer of the developer, and only the agent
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

  // the developer writes about something else: the message of the developer is not the resolution of the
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

test("continuing a blocked request with clarify_request questions via continues without decisions concludes it as superseded", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_cont_q", prompt: "Raise the timeout." })
  const first = await engine.recordReading({ session: "ses_cont_q", requests: [blockingRequest] })
  const firstId = first.raisedIds![0]
  await engine.recordQuestion({ session: "ses_cont_q", requestId: firstId, question: "Which timeout?" })

  await engine.recordPrompt({ session: "ses_cont_q", prompt: "Server timeout, 30s." })
  const second = await engine.recordReading({
    session: "ses_cont_q",
    requests: [
      {
        "requested-action": "raise server timeout to 30s",
        "expected-result": "server timeout is 30s",
        continues: firstId,
      },
    ],
  })
  assert.equal(second.ok, true, second.message)
  assert.deepEqual(second.appliedDecisions, [firstId])

  const plan = readingPlan(second)
  assert.ok(
    plan?.landmarks.some((mark) => mark.kind === "rattorney.decision" && mark.origin === firstId),
    "squirrelevant receives a decision landmark for the auto-superseded parent",
  )

  const records = await engine.viewSession("ses_cont_q")
  const parent = records[0].requests[0]
  assert.equal(parent.decision?.kind, "superseded")
  assert.equal(parent.decision?.reason, "continued")
  assert.equal(parent.state, "superseded")
  assert.equal(records[0].state, STATE_SUPERSEDED)
  assert.equal(parent.awaiting, undefined)
  assert.equal(parent.questions?.[0].resolution, "continued")
  assert.ok(parent.questions?.[0].resolvedAt)

  const open = await engine.viewOpen("ses_cont_q")
  assert.equal(open.some((item) => item.id === firstId), false)
  assert.deepEqual(open.map((item) => item.id), second.raisedIds)
})

test("continuing an unasked blocking ambiguity via continues without decisions concludes it as superseded", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_cont_unasked", prompt: "Raise the timeout." })
  const first = await engine.recordReading({ session: "ses_cont_unasked", requests: [blockingRequest] })
  const firstId = first.raisedIds![0]

  await engine.recordPrompt({ session: "ses_cont_unasked", prompt: "Server timeout, 30s." })
  const second = await engine.recordReading({
    session: "ses_cont_unasked",
    requests: [
      {
        "requested-action": "raise server timeout to 30s",
        "expected-result": "server timeout is 30s",
        continues: firstId,
      },
    ],
  })
  assert.equal(second.ok, true, second.message)
  assert.deepEqual(second.appliedDecisions, [firstId])

  const records = await engine.viewSession("ses_cont_unasked")
  assert.equal(records[0].requests[0].decision?.kind, "superseded")
  assert.equal(records[0].requests[0].decision?.reason, "continued")
  assert.equal(records[0].requests[0].state, "superseded")
  assert.equal(records[0].state, STATE_SUPERSEDED)

  const open = await engine.viewOpen("ses_cont_unasked")
  assert.equal(open.some((item) => item.id === firstId), false)
})

test("continuing a request with open clarify_request questions and no blocking ambiguity concludes it as superseded", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_cont_q_only", prompt: "Edit the config." })
  const first = await engine.recordReading({
    session: "ses_cont_q_only",
    requests: [{ "requested-action": "edit the config", "expected-result": "config updated" }],
  })
  const firstId = first.raisedIds![0]
  await engine.recordQuestion({ session: "ses_cont_q_only", requestId: firstId, question: "Which config file?" })

  await engine.recordPrompt({ session: "ses_cont_q_only", prompt: "The local config.json." })
  const second = await engine.recordReading({
    session: "ses_cont_q_only",
    requests: [
      {
        "requested-action": "edit local config.json",
        "expected-result": "local config.json updated",
        continues: firstId,
      },
    ],
  })
  assert.equal(second.ok, true, second.message)
  assert.deepEqual(second.appliedDecisions, [firstId])

  const records = await engine.viewSession("ses_cont_q_only")
  const parent = records[0].requests[0]
  assert.equal(parent.decision?.kind, "superseded")
  assert.equal(parent.decision?.reason, "continued")
  assert.equal(parent.awaiting, undefined)
  assert.equal(parent.questions?.[0].resolution, "continued")
  assert.equal((await engine.viewOpen("ses_cont_q_only")).some((item) => item.id === firstId), false)
})

test("continuing a blocked unconfirmed parent deduplicates multiple continuations and accepts plain siblings", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_cont_multi", prompt: "Raise timeout and update docs." })
  const first = await engine.recordReading({
    session: "ses_cont_multi",
    requests: [
      blockingRequest,
      { "requested-action": "update docs", "expected-result": "docs updated" },
    ],
  })
  const [blockedId, plainId] = first.raisedIds!
  await engine.markUnconfirmed("ses_cont_multi")
  assert.equal((await engine.viewSession("ses_cont_multi"))[0].requests[0].state, "unconfirmed")

  await engine.recordPrompt({ session: "ses_cont_multi", prompt: "Raise both server and client timeouts to 30s." })
  const second = await engine.recordReading({
    session: "ses_cont_multi",
    requests: [
      { "requested-action": "raise server timeout to 30s", "expected-result": "server timeout is 30s", continues: blockedId },
      { "requested-action": "raise client timeout to 30s", "expected-result": "client timeout is 30s", continues: blockedId },
    ],
  })
  assert.equal(second.ok, true, second.message)
  assert.deepEqual(second.appliedDecisions, [blockedId, plainId])
  const records = await engine.viewSession("ses_cont_multi")
  assert.equal(records[0].requests[0].decision?.kind, "superseded")
  assert.equal(records[0].requests[0].decision?.reason, "continued")
  assert.equal(records[0].requests[1].decision?.kind, "accepted")
  assert.equal(records[0].requests[1].decision?.reason, "unmentioned")
  assert.equal(records[0].state, STATE_COMPLETE)
})

test("an explicit decision on a continued blocked parent is preserved and never duplicated", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_cont_explicit", prompt: "Raise timeout." })
  const expFirst = await engine.recordReading({ session: "ses_cont_explicit", requests: [blockingRequest] })
  const expId = expFirst.raisedIds![0]
  await engine.recordQuestion({ session: "ses_cont_explicit", requestId: expId, question: "Which timeout?" })
  await engine.recordPrompt({ session: "ses_cont_explicit", prompt: "Keep it and add logging." })
  const expSecond = await engine.recordReading({
    session: "ses_cont_explicit",
    requests: [{ "requested-action": "add logging", "expected-result": "logging added", continues: expId }],
    decisions: [{ request: expId, kind: "accepted" }],
  })
  assert.equal(expSecond.ok, true, expSecond.message)
  assert.deepEqual(expSecond.appliedDecisions, [expId])
  const expParent = (await engine.viewSession("ses_cont_explicit"))[0].requests[0]
  assert.equal(expParent.decision?.kind, "accepted")
  assert.equal(expParent.decision?.reason, "mentioned")
})

test("cross-session continues never auto-decides another session's blocked request", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_cross_a", prompt: "Raise timeout.", when: new Date("2026-12-29T10:00:00.000Z") })
  const crossFirst = await engine.recordReading({ session: "ses_cross_a", requests: [blockingRequest] })
  const crossId = crossFirst.raisedIds![0]
  await engine.recordPrompt({ session: "ses_cross_b", prompt: "Continue from session A.", when: new Date("2026-12-29T10:00:01.000Z") })
  const crossSecond = await engine.recordReading({
    session: "ses_cross_b",
    requests: [{ "requested-action": "raise server timeout", "expected-result": "server timeout raised", continues: crossId }],
  })
  assert.equal(crossSecond.ok, true, crossSecond.message)
  assert.deepEqual(crossSecond.appliedDecisions, [])
  assert.equal((await engine.viewSession("ses_cross_a"))[0].requests[0].decision, undefined)
  assert.equal((await engine.viewOpen("ses_cross_a")).some((item) => item.id === crossId), true)
})
}

// --- judgement-needed.test.ts ---
{
/**
 * D13 and D30: the request that waits for the judgement of the developer.
 *
 * A `judgement-needed` validation does not stop the work and does not stop the commit, but
 * the request stays on the list of open requests: the commit of the agent is not the
 * decision of the developer. The decision comes when the developer decides; until then every later governing
 * message carries the request (SRQ-RAT-126). A blocking question waits for the answer of the developer
 * and is never accepted automatically (D30).
 */

/** The request the tests raise: a plain request without an open question. */
const plainRequest = {
  "requested-action": "raise the timeout",
  "expected-result": "the timeout is 30s",
}

/** Raise a request and validate it with the verdict that waits for the judgement of the developer. */
async function raiseJudgementNeeded(
  engine: RequestContractEngine,
  session: string,
): Promise<string> {
  await engine.recordPrompt({ session, prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session, requests: [plainRequest] })
  const requestId = read.raisedIds![0]
  await engine.recordValidation({
    session,
    requestId,
    verdict: "judgement-needed",
    expectedResult: "the timeout is 30s",
    evidence: "the change is done, the judgement of the developer is missing",
  })
  return requestId
}

/** Read the request of the first message of a session. */
function firstRequest(records: Awaited<ReturnType<RequestContractEngine["viewSession"]>>) {
  return records[0].requests[0]
}

test("a request that waits for the judgement of the developer stays on the list of open requests (D13)", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const requestId = await raiseJudgementNeeded(engine, "ses_j")

  const open = await engine.viewOpen("ses_j")
  const entry = open.find((item) => item.id === requestId)
  assert.ok(entry, "the request that waits for the judgement stays on the list of open requests")
  assert.equal(entry!.state, "open")
  assert.equal(entry!.judgementNeeded, true)

  const records = await engine.viewSession("ses_j")
  assert.equal(firstRequest(records).decision, undefined)
  assert.equal(firstRequest(records).state, "open")
})

test("the contract state lists the request that waits for the judgement as active", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await raiseJudgementNeeded(engine, "ses_state")

  const records = await engine.viewSession("ses_state")
  const snapshot = await buildContractState({ engine, records, current: records[records.length - 1] })
  assert.equal(snapshot.activeRequests.length, 1)
  assert.equal(snapshot.activeRequests[0].meaning, "raise the timeout")
})

test("the contract state names requests by their headline and keeps what they ask for", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const session = "ses_titles"
  await engine.recordPrompt({ session, prompt: "Raise the timeout." })
  const first = await engine.recordReading({ session, requests: [{ ...plainRequest, title: "Raise the timeout" }] })
  const earlier = first.raisedIds![0]!
  await engine.recordValidation({ session, requestId: earlier, verdict: "completed", evidence: "the timeout is 30s" })

  await engine.recordPrompt({ session, prompt: "Document it and test it." })
  await engine.recordReading({
    session,
    requests: [
      { title: "Document the timeout", "requested-action": "describe the new timeout in the guide", "expected-result": "the guide names 30s", continues: earlier },
      { "requested-action": "test the new timeout", "expected-result": "a test covers 30s", continues: earlier },
    ],
  })

  const records = await engine.viewSession(session)
  const { requests } = await buildContractState({ engine, records, current: records[records.length - 1]! })
  assert.deepEqual(
    requests.map(({ title, meaning }) => ({ title, meaning })),
    [
      { title: "Document the timeout", meaning: "describe the new timeout in the guide" },
      { title: undefined, meaning: "test the new timeout" },
    ],
  )
  assert.ok(requests.every((request) => !("continues" in request)), "the thread already names the earlier requests")
  assert.ok(requests.every(({ thread }) => thread.includes(plainRequest["requested-action"])))
})

test("a completed validation leaves the list of open requests", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_done", prompt: "Raise the timeout." })
  const read = await engine.recordReading({ session: "ses_done", requests: [plainRequest] })
  const requestId = read.raisedIds![0]
  await engine.recordValidation({
    session: "ses_done",
    requestId,
    verdict: "completed",
    evidence: "the timeout is 30s",
  })

  const open = await engine.viewOpen("ses_done")
  assert.equal(open.some((item) => item.id === requestId), false)
})

test("the commit of the agent is not the decision of the developer (D13)", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const requestId = await raiseJudgementNeeded(engine, "ses_commit")

  const concluded = await engine.concludeByCommit({
    requestId,
    sessionId: "ses_commit",
    commitSha: "abc1234",
  })
  assert.equal(concluded, false, "the commit concludes nothing")

  const records = await engine.viewSession("ses_commit")
  assert.equal(firstRequest(records).decision, undefined)
  const open = await engine.viewOpen("ses_commit")
  assert.ok(
    open.some((item) => item.id === requestId),
    "the request stays on the list of open requests after the commit",
  )
})

test("the reading of a later message leaves the request that waits for the judgement undecided (SRQ-RAT-126)", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  const requestId = await raiseJudgementNeeded(engine, "ses_next")

  await engine.recordPrompt({ session: "ses_next", prompt: "Something else." })
  await engine.recordReading({
    session: "ses_next",
    requests: [{ "requested-action": "something else", "expected-result": "it is done" }],
  })

  const records = await engine.viewSession("ses_next")
  assert.equal(firstRequest(records).decision, undefined)
  assert.deepEqual(records[1].carried, [requestId], "the later message carries the request")
  const open = await engine.viewOpen("ses_next")
  assert.equal(
    open.some((item) => item.id === requestId),
    true,
    "the undecided request stays on the list of open requests",
  )
})

test("a request with a blocking question is never accepted automatically (D30)", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_q", prompt: "Raise the timeout." })
  const read = await engine.recordReading({
    session: "ses_q",
    requests: [
      {
        ...plainRequest,
        ambiguity: { text: "which timeout", verdict: "blocking" as const },
      },
    ],
  })
  const requestId = read.raisedIds![0]
  await engine.recordQuestion({ session: "ses_q", requestId, question: "Which timeout?" })
  await engine.recordValidation({
    session: "ses_q",
    requestId,
    verdict: "judgement-needed",
    evidence: "the judgement of the developer is missing",
  })

  await engine.recordPrompt({ session: "ses_q", prompt: "Something else." })
  await engine.recordReading({
    session: "ses_q",
    requests: [{ "requested-action": "something else", "expected-result": "it is done" }],
  })

  const records = await engine.viewSession("ses_q")
  assert.equal(firstRequest(records).decision, undefined, "the blocking question is not answered away")
  const open = await engine.viewOpen("ses_q")
  assert.ok(
    open.some((item) => item.id === requestId),
    "the request with the open question stays on the list of open requests",
  )
})

test("the MCP tool keeps the request that waits for the judgement on the open list", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({ engine, store })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_tool",
    warn: () => {},
  }
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const res = (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )) as JsonRpcResponse
    const result = res.result as { content?: Array<{ type: string; text?: string }> }
    return result.content?.[0]?.text ?? ""
  }

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_tool",
    prompt: "Raise the timeout.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const read = await call("read_request", { requests: [plainRequest] })
  const requestId = /Request ids: ([^\s.]+)\./.exec(read)?.[1]
  assert.ok(requestId, "the reading names the request it raised")

  await call("validate_request", {
    request: requestId,
    verdict: "judgement-needed",
    evidence: "the judgement is missing",
  })

  const listed = await call("list_open_requests", {})
  const open = parseMarkedJson(listed).open as Array<{ id: string; judgementNeeded?: boolean }>
  const entry = open.find((item) => item.id === requestId)
  assert.ok(entry, "the request that waits for the judgement stays on the open list of the tool")
  assert.equal(entry!.judgementNeeded, true)
})
}

// --- carried-judgement.test.ts ---
{
const SESSION = "ses_carried"
const REQUEST = { "requested-action": "raise the timeout", "expected-result": "the timeout is 30s" }
const NEXT = { "requested-action": "fix the log line", "expected-result": "the log line names the session" }

/** Raise a request on the first message and validate it with the verdict that waits for the developer. */
async function raiseJudgementNeeded(engine: RequestContractEngine): Promise<string> {
  await engine.recordPrompt({ session: SESSION, prompt: "Raise the timeout.", origin: "user" })
  const read = await engine.recordReading({ session: SESSION, requests: [REQUEST] })
  const requestId = read.raisedIds![0]
  await engine.recordValidation({ session: SESSION, requestId, verdict: "judgement-needed", evidence: "done, the developer decides" })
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

  await engine.closeRequests({ requestIds: [carried], kind: "accepted", reason: "the developer accepted it" })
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

test("continuing an undecided judgement-needed request via continues without decisions still carries it per SRQ-RAT-126", async () => {
  for (const withBlockingAmbiguity of [false, true]) {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const session = withBlockingAmbiguity ? "ses_carried_cont_block" : "ses_carried_cont_plain"
    await engine.recordPrompt({ session, prompt: "Raise the timeout.", origin: "user" })
    const first = await engine.recordReading({
      session,
      requests: [
        withBlockingAmbiguity
          ? { ...REQUEST, ambiguity: { text: "which timeout", verdict: "blocking" as const } }
          : REQUEST,
      ],
    })
    const carried = first.raisedIds![0]
    if (withBlockingAmbiguity) {
      await engine.recordQuestion({ session, requestId: carried, question: "Which timeout?" })
    }
    await engine.recordValidation({
      session,
      requestId: carried,
      verdict: "judgement-needed",
      evidence: "done, the developer decides",
    })

    const nextPrompt = await engine.recordPrompt({ session, prompt: "Also refine the log line.", origin: "user" })
    assert.deepEqual(nextPrompt.carried, [carried])

    const read = await engine.recordReading({
      session,
      requests: [{ ...NEXT, continues: carried }],
    })
    assert.equal(read.ok, true, read.message)
    assert.deepEqual(read.appliedDecisions, [])
    assert.equal(await decisionOf(store, carried), undefined, "judgement-needed parent stays undecided")
    assert.match(read.message, new RegExp(`${carried} \\(no decision\\)`))
    assert.equal((await engine.viewOpen(session)).some((item) => item.id === carried), true)

    const refused = await engine.recordValidation({
      session,
      requestId: read.raisedIds![0],
      verdict: "completed",
      evidence: "fixed",
    })
    assert.equal(refused.ok, false, "SRQ-RAT-126 still refuses validation until an explicit decision is recorded")
    assert.match(refused.message, new RegExp(carried))
  }
})
}

// --- chat-only-reading.test.ts ---
{
const SESSION = "ses_chat_only_open"
const FIRST = { "requested-action": "fix the parser", "expected-result": "parser test passes" }
const SECOND = { "requested-action": "update the docs", "expected-result": "docs mention the new flag" }
const THIRD = { "requested-action": "add a regression test", "expected-result": "regression test passes" }

test("a chat-only reading leaves earlier open requests open instead of auto-accepting them as unmentioned", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: SESSION, prompt: "Fix the parser and update the docs.", origin: "user" })
  const initial = await engine.recordReading({ session: SESSION, requests: [FIRST, SECOND] })
  assert.equal(initial.ok, true, initial.message)
  const [r1, r2] = initial.raisedIds!

  await engine.recordPrompt({ session: SESSION, prompt: "Quick question: where is the config?", origin: "user" })
  const chatRead = await engine.recordReading({ session: SESSION, chat: "no task - side question" })
  assert.equal(chatRead.ok, true, chatRead.message)
  assert.deepEqual(chatRead.appliedDecisions, [])

  const records = await engine.viewSession(SESSION)
  assert.equal(records[0].requests[0].decision, undefined, "first open request is not auto-accepted by a chat note")
  assert.equal(records[0].requests[1].decision, undefined, "second open request is not auto-accepted by a chat note")

  const openIds = (await engine.viewOpen(SESSION)).map((item) => item.id)
  assert.deepEqual(openIds, [r1, r2])

  const contract = await buildContractState({ engine, records, current: records[records.length - 1] })
  assert.equal(contract.isChatOnly, true)
  assert.equal(contract.activeRequests.length, 2, "open requests stay active across a chat-only turn")

  const gate = await engine.checkGate({ session: SESSION, tool: "write", input: { filePath: "/a.ts" } })
  assert.equal(gate.allowed, true, "open earlier work still covers edits after a chat-only side note")
})

test("a chat-only reading applies explicit decisions without auto-accepting unmentioned open requests", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: SESSION, prompt: "Fix the parser and update the docs.", origin: "user" })
  const initial = await engine.recordReading({ session: SESSION, requests: [FIRST, SECOND] })
  const [r1, r2] = initial.raisedIds!

  await engine.recordPrompt({ session: SESSION, prompt: "The parser fix looks good, keep going on docs.", origin: "user" })
  const chatRead = await engine.recordReading({
    session: SESSION,
    chat: "no task - feedback",
    decisions: [{ request: r1, kind: "accepted" }],
  })
  assert.equal(chatRead.ok, true, chatRead.message)
  assert.deepEqual(chatRead.appliedDecisions, [r1])

  const records = await engine.viewSession(SESSION)
  assert.equal(records[0].requests[0].decision?.kind, "accepted")
  assert.equal(records[0].requests[0].decision?.reason, "mentioned")
  assert.equal(records[0].requests[1].decision, undefined, "unmentioned request stays open")
  assert.deepEqual((await engine.viewOpen(SESSION)).map((item) => item.id), [r2])
})

test("upgrading a chat-only message to a request still auto-accepts unmentioned eligible requests", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: SESSION, prompt: "Fix the parser.", origin: "user" })
  const initial = await engine.recordReading({ session: SESSION, requests: [FIRST] })
  const r1 = initial.raisedIds![0]

  await engine.recordPrompt({ session: SESSION, prompt: "Actually add a regression test.", origin: "user" })
  await engine.recordReading({ session: SESSION, chat: "no task - side note" })
  assert.deepEqual((await engine.viewOpen(SESSION)).map((item) => item.id), [r1])

  const upgrade = await engine.recordReading({ session: SESSION, requests: [THIRD] })
  assert.equal(upgrade.ok, true, upgrade.message)
  const records = await engine.viewSession(SESSION)
  assert.equal(records[0].requests[0].decision?.kind, "accepted")
  assert.equal(records[0].requests[0].decision?.reason, "unmentioned")
})
}
