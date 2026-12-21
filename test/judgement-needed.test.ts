import test from "node:test"
import assert from "node:assert/strict"
import { parseMarkedJson } from "./work-cli-helpers.js"
import {
  buildContractState,
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

/**
 * D13 and D30: the request that waits for the judgement of Simon.
 *
 * A `judgement-needed` validation does not stop the work and does not stop the commit, but
 * the request stays on the list of open requests: the commit of the agent is not the
 * decision of Simon. The decision comes when Simon decides; until then every later governing
 * message carries the request (SRQ-RAT-126). A blocking question waits for the answer of Simon
 * and is never accepted automatically (D30).
 */

/** The request the tests raise: a plain request without an open question. */
const plainRequest = {
  "requested-action": "raise the timeout",
  "expected-result": "the timeout is 30s",
}

/** Raise a request and validate it with the verdict that waits for the judgement of Simon. */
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
    evidence: "the change is done, the judgement of Simon is missing",
  })
  return requestId
}

/** Read the request of the first message of a session. */
function firstRequest(records: Awaited<ReturnType<RequestContractEngine["viewSession"]>>) {
  return records[0].requests[0]
}

test("a request that waits for the judgement of Simon stays on the list of open requests (D13)", async () => {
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

test("the commit of the agent is not the decision of Simon (D13)", async () => {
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
    evidence: "the judgement of Simon is missing",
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
