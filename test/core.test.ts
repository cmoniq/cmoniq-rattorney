import test from "node:test"
import assert from "node:assert/strict"
import { commandChangesSomething, isRattorneySelfCommand, MemoryStore, RequestContractEngine, STATE_ACCEPTED, STATE_BLOCKED, STATE_COMPLETE, STATE_QUESTION, STATE_READING, STATE_REPORTED, STATE_SUPERSEDED, STATE_UNVALIDATED, STATE_VALIDATED, STATE_WORKING, toolChangesSomething } from "../src/index.js"
import { askedQuestionsOf } from "../src/core/questions.js"
import { TEST_PROJECTS } from "./projects.js"
import { REQUEST_OPEN, REQUEST_UNCONFIRMED } from "../src/core/states.js"
import { createClaudeCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { splitRequestChain } from "../src/core/request-chain.js"

// --- core.test.ts ---
{
test("full happy path: prompt -> reading -> work -> validation with evidence -> response -> commit conclusion", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  const msg = await engine.recordPrompt({ session: "ses_1", prompt: "Add a health endpoint.", repo: "/repo" })
  assert.equal(msg.state, STATE_READING)

  // Gate blocks writes before reading.
  const before = await engine.checkGate({ session: "ses_1", tool: "write", input: { filePath: "/repo/a.ts" } })
  assert.equal(before.allowed, false)
  assert.equal(before.state, STATE_READING)

  // rattorney self-commands are allowed even while gated.
  assert.equal(isRattorneySelfCommand("rattorney request reading --chat 'no task'"), true)
  assert.equal(commandChangesSomething("rattorney request reading"), false)

  const read = await engine.recordReading({
    session: "ses_1",
    facts: "Service lacks /health.",
    "self-disclosure": "The developer prioritizes lightweight readiness checks.",
    mood: [{ target: "service", sentiment: "pragmatic" }],
    requests: [
      {
        "requested-action": "add /health endpoint",
        "expected-result": "GET /health returns 200",
        "higher-goal": "enable health probes",
      },
    ],
  })
  assert.equal(read.ok, true)
  assert.equal(read.record?.state, STATE_WORKING)
  assert.equal(read.raisedIds?.length, 1)

  // Gate lets writes through once reading is recorded.
  const during = await engine.checkGate({ session: "ses_1", tool: "write", input: { filePath: "/repo/a.ts" } })
  assert.equal(during.allowed, true)
  await engine.recordWrittenPaths("ses_1", ["src/health.ts"])

  // Validation records observed evidence.
  const reqId = read.raisedIds![0]
  const val = await engine.recordValidation({
    session: "ses_1",
    requestId: reqId,
    verdict: "completed",
    expectedResult: "GET /health returns 200",
    evidence: "curl localhost:3000/health -> 200 OK",
  })
  assert.equal(val.ok, true)
  assert.equal(val.record?.state, STATE_VALIDATED)
  assert.equal(val.record?.requests[0].validation?.evidence, "curl localhost:3000/health -> 200 OK")

  // Response transitions to reported.
  const rep = await engine.recordResponse({ session: "ses_1", response: "Added /health." })
  assert.equal(rep?.state, STATE_REPORTED)

  // Approved commit concludes the validated request.
  const concluded = await engine.concludeByCommit({ requestId: reqId, sessionId: "ses_1", commitSha: "abc1234" })
  assert.equal(concluded, true)
  const final = await store.getMessage(msg.id)
  assert.equal(final?.value.state, STATE_ACCEPTED)
  assert.equal(final?.value.requests[0].decision?.commit, "abc1234")
})

test("read-only shortcut preserves message fields, skips validation, and closes to reported", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_ro", prompt: "What does X do?" })
  const read = await engine.recordReading({
    session: "ses_ro",
    facts: "User asks about X.",
    "self-disclosure": "User is auditing X.",
    mood: [{ target: "X", sentiment: "curious" }],
    chat: "no task - read-only",
  })
  assert.equal(read.ok, true)
  assert.equal(read.record?.state, STATE_WORKING)
  assert.equal(read.record?.requests.length, 0)
  assert.equal(read.record?.message?.chat, "no task - read-only")
  assert.equal(read.record?.message?.facts, "User asks about X.")

  const rep = await engine.recordResponse({ session: "ses_ro", response: "X does Y." })
  assert.equal(rep?.state, STATE_REPORTED)
})

test("TST-RAT-028: recording a request on a message holding a chat note replaces the chat note (SRQ-RAT-026)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_chat_replace", prompt: "Inspect X, and fix it if broken." })

  const chatRead = await engine.recordReading({
    session: "ses_chat_replace",
    facts: "User wants X inspected first.",
    chat: "no task - read-only",
  })
  assert.equal(chatRead.ok, true)
  assert.equal(chatRead.record?.message?.chat, "no task - read-only")
  assert.equal(chatRead.record?.requests.length, 0)

  // A second chat-only reading on the same message is refused.
  const duplicateChat = await engine.recordReading({
    session: "ses_chat_replace",
    chat: "still read-only",
  })
  assert.equal(duplicateChat.ok, false)

  // Recording a request replaces the chat note while keeping the message reading and enabling work.
  const promoted = await engine.recordReading({
    session: "ses_chat_replace",
    requests: [
      {
        "requested-action": "Fix the bug in X",
        "expected-result": "X unit test passes",
      },
    ],
  })
  assert.equal(promoted.ok, true)
  assert.equal(promoted.record?.message?.chat, undefined, "chat note must be removed once replaced by a request")
  assert.equal(promoted.record?.message?.facts, "User wants X inspected first.")
  assert.equal(promoted.record?.requests.length, 1)
  assert.equal(promoted.record?.state, STATE_WORKING)

  const persisted = await store.getMessage(promoted.record!.id)
  assert.equal(persisted?.value.message?.chat, undefined)
  assert.equal(persisted?.value.requests.length, 1)

  // Once replaced by a request, a further reading on the same message is refused.
  const thirdRead = await engine.recordReading({
    session: "ses_chat_replace",
    requests: [{ "requested-action": "extra", "expected-result": "extra" }],
  })
  assert.equal(thirdRead.ok, false)
})

test("blocking ambiguity enforces blocked -> question -> next-message decision flow", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_b", prompt: "Raise timeout to 30s." })

  // Ambiguity without verdict is refused.
  const bad = await engine.recordReading({
    session: "ses_b",
    requests: [
      {
        "requested-action": "raise timeout",
        "expected-result": "timeout is 30s",
        ambiguity: { text: "which timeout" } as never,
      },
    ],
  })
  assert.equal(bad.ok, false)

  // Valid blocking ambiguity puts record in `blocked` and gate denies.
  const blocked = await engine.recordReading({
    session: "ses_b",
    requests: [
      {
        "requested-action": "raise timeout",
        "expected-result": "timeout is 30s",
        ambiguity: { text: "client or server timeout", verdict: "blocking" },
      },
    ],
  })
  assert.equal(blocked.ok, true)
  assert.equal(blocked.record?.state, STATE_BLOCKED)

  const gateBlocked = await engine.checkGate({ session: "ses_b", tool: "write", input: { filePath: "/a.ts" } })
  assert.equal(gateBlocked.allowed, false)
  assert.equal(gateBlocked.state, STATE_BLOCKED)

  // Asking one or more clarifying questions moves to `question` (still gated); additional questions append cleanly.
  const reqId = blocked.raisedIds![0]
  const q1 = await engine.recordQuestion({ session: "ses_b", requestId: reqId, question: "Client or server timeout?" })
  assert.equal(q1.ok, true)
  assert.equal(q1.record?.state, STATE_QUESTION)

  const q2 = await engine.recordQuestion({ session: "ses_b", requestId: reqId, question: "Should retries also change?" })
  assert.equal(q2.ok, true)
  assert.deepEqual(q2.questions, ["Client or server timeout?", "Should retries also change?"])

  const gateQuestion = await engine.checkGate({ session: "ses_b", tool: "write", input: { filePath: "/a.ts" } })
  assert.equal(gateQuestion.allowed, false)
  assert.equal(gateQuestion.state, STATE_QUESTION)

  // Next user message supersedes the blocked request and opens a continuation.
  await engine.recordPrompt({ session: "ses_b", prompt: "Server timeout." })
  const nextRead = await engine.recordReading({
    session: "ses_b",
    requests: [
      {
        "requested-action": "raise server timeout to 30s",
        "expected-result": "server timeout is 30s",
        continues: reqId,
      },
    ],
    decisions: [{ request: reqId, kind: "superseded" }],
  })
  assert.equal(nextRead.ok, true)
  const firstRecord = (await engine.viewSession("ses_b"))[0]
  assert.equal(firstRecord.state, STATE_SUPERSEDED)

  const thread = await engine.viewThread(reqId)
  assert.equal(thread.length, 2)
  assert.equal(thread[1].request.continues, reqId)
})

test("two clarification rounds: the successor continues the one the developer answered, and both rounds stay on record in order", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // Round 1: the request can be read two ways, so the agent asks and the record waits.
  await engine.recordPrompt({ session: "ses_rounds", prompt: "Make the resolver static." })
  const first = await engine.recordReading({
    session: "ses_rounds",
    requests: [
      {
        "requested-action": "make the resolver static",
        "expected-result": "the resolver is static",
        ambiguity: { text: "which resolver and which DNS servers", verdict: "blocking" },
      },
    ],
  })
  assert.equal(first.record?.state, STATE_BLOCKED)
  const firstId = first.raisedIds![0]
  const question1 = await engine.recordQuestion({
    session: "ses_rounds",
    requestId: firstId,
    question: "Which resolver?",
  })
  assert.equal(question1.record?.state, STATE_QUESTION)

  // the developer's answer leaves it open: the successor request continues the first one and asks again.
  // The question of the round it answers stays open until the reading records the resolution.
  await engine.recordPrompt({ session: "ses_rounds", prompt: "The one in the repo." })
  const second = await engine.recordReading({
    session: "ses_rounds",
    requests: [
      {
        "requested-action": "make the resolver in the repo static",
        "expected-result": "the resolver in the repo is static",
        continues: firstId,
        ambiguity: { text: "which DNS servers", verdict: "blocking" },
      },
    ],
    decisions: [{ request: firstId, kind: "superseded" }],
  })
  assert.equal(second.record?.state, STATE_BLOCKED)
  const secondId = second.raisedIds![0]
  assert.equal(second.record?.requests[0].continues, firstId)
  const question2 = await engine.recordQuestion({
    session: "ses_rounds",
    requestId: secondId,
    question: "Which DNS servers?",
  })
  assert.equal(question2.record?.state, STATE_QUESTION)

  // the developer answers again: the second round is concluded, the work is validated, the record reports.
  await engine.recordPrompt({ session: "ses_rounds", prompt: "The ones of the config." })
  const third = await engine.recordReading({
    session: "ses_rounds",
    requests: [
      {
        "requested-action": "make the resolver in the repo static with the DNS servers of the config",
        "expected-result": "the resolver in the repo is static",
        continues: secondId,
      },
    ],
    decisions: [{ request: secondId, kind: "superseded" }],
  })
  const thirdId = third.raisedIds![0]
  await engine.recordValidation({
    session: "ses_rounds",
    requestId: thirdId,
    verdict: "completed",
    evidence: "the resolver in the repo names the DNS servers of the config",
  })
  await engine.recordResponse({ session: "ses_rounds", response: "The resolver in the repo is static." })

  // The rounds on record, in order: each one continues the one before it, and each one is
  // concluded `superseded` once its successor answers it.
  const records = await engine.viewSession("ses_rounds")
  assert.equal(records.length, 3)
  assert.equal(records[0].state, STATE_SUPERSEDED)
  assert.equal(records[1].state, STATE_SUPERSEDED)
  assert.equal(records[2].state, STATE_REPORTED)
  assert.equal(records[0].requests[0].decision?.kind, "superseded")
  assert.equal(records[1].requests[0].decision?.kind, "superseded")
  assert.equal(records[2].requests[0].continues, secondId)
  // The question of a round stays on the round it was asked on, in the order it was asked:
  // the reading that continues the request resolves it, and its text is not deleted.
  assert.deepEqual(askedQuestionsOf(records[0].requests[0]).map((q) => q.question), ["Which resolver?"])
  assert.deepEqual(askedQuestionsOf(records[1].requests[0]).map((q) => q.question), ["Which DNS servers?"])

  // The thread of the first request holds both rounds in the order they happened.
  const thread = await engine.viewThread(firstId)
  assert.equal(thread.length, 3)
  assert.equal(thread[0].request.id, firstId)
  assert.equal(thread[1].request.continues, firstId)
  assert.equal(thread[2].request.continues, secondId)
})

test("unvalidated response keeps gate closed with state-accurate reason; mixed decisions yield complete", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_u", prompt: "Do A and B." })
  const read = await engine.recordReading({
    session: "ses_u",
    requests: [
      { "requested-action": "do A", "expected-result": "A done" },
      { "requested-action": "do B", "expected-result": "B done" },
    ],
  })
  await engine.recordResponse({ session: "ses_u", response: "Did A and B." })
  const gate = await engine.checkGate({ session: "ses_u", tool: "write", input: { filePath: "/x.ts" } })
  assert.equal(gate.allowed, false)
  assert.equal(gate.state, STATE_UNVALIDATED)
  assert.match(gate.reason ?? "", /rattorney request validation/)

  // Mixed decisions on the two requests conclude the message as `complete`.
  const [idA, idB] = read.raisedIds!
  await engine.recordPrompt({ session: "ses_u", prompt: "A is good, redo B." })
  await engine.recordReading({
    session: "ses_u",
    requests: [{ "requested-action": "redo B", "expected-result": "B redone", continues: idB }],
    decisions: [
      { request: idA, kind: "accepted" },
      { request: idB, kind: "superseded" },
    ],
  })
  const records = await engine.viewSession("ses_u")
  assert.equal(records[0].state, STATE_COMPLETE)
})

test("cross-session scope guard refuses paths claimed by another open request, allows own/shared/exempt", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_other", prompt: "Edit foo.", repo: "/repo" })
  const rOther = await engine.recordReading({
    session: "ses_other",
    requests: [{ "requested-action": "edit foo", "expected-result": "foo edited" }],
  })
  await engine.recordWrittenPaths("ses_other", ["src/foo.ts", "07_agents_docs/requests/a.json"])

  // Another session touching src/foo.ts conflicts; exempt archive path and unclaimed bar.ts pass.
  const { hard, advisory } = await engine.checkScope({
    session: "ses_mine",
    repo: "/repo",
    paths: ["src/foo.ts", "src/bar.ts", "07_agents_docs/requests/a.json"],
  })
  assert.equal(hard.length, 1)
  assert.equal(hard[0].path, "src/foo.ts")
  assert.equal(hard[0].session, "ses_other")
  assert.equal(hard[0].request, rOther.raisedIds![0])
  assert.equal(advisory.length, 0)

  // Once ses_other validates its request, the path is released.
  await engine.recordValidation({ session: "ses_other", requestId: rOther.raisedIds![0], verdict: "completed" })
  const after = await engine.checkScope({ session: "ses_mine", repo: "/repo", paths: ["src/foo.ts"] })
  assert.equal(after.hard.length, 0)
  assert.equal(after.advisory.length, 0)
})

test("write detection catches shell command substitution, mutating git/find, and MCP writes", () => {
  assert.equal(commandChangesSomething("ls -la /tmp 2>&1"), false)
  assert.equal(commandChangesSomething("echo '$(safe)'"), false)
  assert.equal(commandChangesSomething("git status"), false)
  assert.equal(commandChangesSomething("find /tmp -name '*.ts'"), false)

  assert.equal(commandChangesSomething("echo `rm -rf /tmp/x`"), true)
  assert.equal(commandChangesSomething("echo $(touch /tmp/x)"), true)
  assert.equal(commandChangesSomething('echo "$(touch /tmp/x)"'), true)
  assert.equal(commandChangesSomething("git branch -D old"), true)
  assert.equal(commandChangesSomething("find /tmp -delete"), true)
  assert.equal(toolChangesSomething("redmine_request", { method: "get" }), false)
  assert.equal(toolChangesSomething("redmine_request", { method: "put" }), true)
})

test("a reading keeps the requirements that govern the request, in the canonical form", async () => {
  const engine = new RequestContractEngine(new MemoryStore(), undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_req", prompt: "Add the requirement binding." })

  const read = await engine.recordReading({
    session: "ses_req",
    requests: [
      {
        "requested-action": "add the requirement binding",
        "expected-result": "the reading carries the requirements",
        requirements: ["PRQ-RAT-001", "SRQ-RAT-015", "PRQ-RAT-001"],
      },
    ],
  })

  assert.equal(read.ok, true)
  // The project comes from the prefix of the id, the spaces around a value are gone, the duplicate is gone.
  assert.deepEqual(read.record?.requests[0].reading?.requirements, [
    { project: "rattorney", prqs: ["PRQ-RAT-001"], srqs: ["SRQ-RAT-015"] },
  ])
})
}

// --- core-requirements.test.ts ---
{
test("a reading may cite the requirements of several projects", async () => {
  const engine = new RequestContractEngine(new MemoryStore(), undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_multi", prompt: "Bind two projects." })

  const read = await engine.recordReading({
    session: "ses_multi",
    requests: [
      {
        "requested-action": "bind two projects",
        "expected-result": "both projects are cited",
        requirements: ["SRQ-RAT-015", "UC-HRN-001", "SRQ-HRN-025"],
      },
    ],
  })

  assert.equal(read.ok, true)
  // Every id names its own project - the project comes from the prefix of the id.
  assert.deepEqual(read.record?.requests[0].reading?.requirements, [
    { project: "rattorney", srqs: ["SRQ-RAT-015"] },
    { project: "simon_ide", ucs: ["UC-HRN-001"], srqs: ["SRQ-HRN-025"] },
  ])
})

test("a reading without requirements keeps the shape it had before the binding existed", async () => {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: "ses_plain", prompt: "No requirement here." })

  const read = await engine.recordReading({
    session: "ses_plain",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true)
  // The field is left out entirely - a record of the old shape stays a record of that shape.
  assert.equal("requirements" in (read.record?.requests[0].reading ?? {}), false)
})

test("a citation that cannot be resolved is refused", async () => {
  const engine = new RequestContractEngine(new MemoryStore(), undefined, TEST_PROJECTS)
  await engine.recordPrompt({ session: "ses_wrong", prompt: "Cite wrongly." })

  // An id whose prefix names a project that this workspace does not register.
  const unknownPrefix = await engine.recordReading({
    session: "ses_wrong",
    requests: [
      {
        "requested-action": "cite wrongly",
        "expected-result": "the citation is refused",
        requirements: ["SRQ-ZZZ-015"],
      },
    ],
  })
  assert.equal(unknownPrefix.ok, false)
  assert.match(unknownPrefix.message, /ZZZ/)

  // A value that is not a plain id at all.
  await engine.recordPrompt({ session: "ses_shape", prompt: "Cite with the wrong shape." })
  const notAnId = await engine.recordReading({
    session: "ses_shape",
    requests: [
      {
        "requested-action": "cite with the wrong shape",
        "expected-result": "the citation is refused",
        requirements: ["SRQ-RAT-015", { project: "rattorney", srqs: ["SRQ-RAT-015"] } as never],
      },
    ],
  })
  assert.equal(notAnId.ok, false)
  // The refusal names the rule and the example of the rule.
  assert.match(notAnId.message, /SRQ-RAT-140/)
})

test("read-only reqcoon lookups pass before reading while mutating reqcoon commands remain gated", () => {
  assert.equal(toolChangesSomething("bash", { command: "reqcoon search --project rattorney gate" }), false)
  assert.equal(toolChangesSomething("bash", { command: "cd ~/simon_ide && reqcoon show SRQ-RAT-015 --chain --tests" }), false)
  assert.equal(toolChangesSomething("bash", { command: 'reqcoon ontology "land on main" --json' }), false)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon ontology --check" }), false)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon ontology --json > graph.json" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon ontology land && reqcoon sync" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon report --root ~/simon_ide --json" }), false)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon attest --system rattorney" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon review --system rattorney --status fulfilled" }), true)
  assert.equal(toolChangesSomething("bash", { command: "reqcoon search --project rattorney gate > out.txt" }), true)
})
}

// --- engine-explicit-values.test.ts ---
{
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
}

// --- request-chain.test.ts ---
{
const SESSION = "ses_chain"
const READING = `rattorney request reading --session ${SESSION} --json '{"requests":[{"requested-action":"fix | the; bug > now","expected-result":"done && green"}]}'`
const BLOCKING = `rattorney request reading --session ${SESSION} --json '{"requests":[{"requested-action":"fix it","expected-result":"done","ambiguity":{"text":"which bug?","verdict":"Blocking"}}]}'`
const CHAT = `rattorney request reading --session ${SESSION} --chat "thanks, nothing to do"`

/** A session whose governing message has no reading yet. */
async function unreadSession(): Promise<RequestContractEngine> {
  const engine = new RequestContractEngine(new MemoryStore())
  await engine.recordPrompt({ session: SESSION, prompt: "fix the bug", origin: "user" })
  return engine
}

async function allowed(engine: RequestContractEngine, command: string): Promise<boolean> {
  return (await engine.checkGate({ session: SESSION, tool: "bash", input: { command } })).allowed
}

test("a pipe and a redirect after the reading are allowed before any reading", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${READING} 2>&1 | grep ok`), true)
  assert.equal(await allowed(engine, `${READING} >/dev/null`), true)
  assert.equal(await allowed(engine, `${CHAT} 2>&1 | tail -3`), true)
})

test("a write chained after a reading with a request is judged after the reading and allowed", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${READING} && touch x`), true)
  assert.equal(await allowed(engine, `${READING}; touch x`), true)
  assert.equal(await allowed(engine, `${READING} || touch x`), true)
  assert.equal(await allowed(engine, `${READING} > reading.json`), true, "the redirect into a file is a further command")
})

test("a write chained after a chat note is refused, because the chat note raises no work", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${CHAT} && touch x`), false)
})

test("a write chained after a reading with a blocking ambiguity is refused", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `${BLOCKING} && touch x`), false)
})

test("a write chained after another rattorney request command is judged on the state that command leaves", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `rattorney request status --session ${SESSION} | head -3`), true)
  assert.equal(await allowed(engine, `rattorney request status --session ${SESSION} && touch x`), false)

  await engine.recordReading({ session: SESSION, requests: [{ "requested-action": "fix", "expected-result": "done" }] })
  assert.equal(await allowed(engine, `rattorney request status --session ${SESSION} && touch x`), true)
})

test("a shell command that does not start with rattorney request is judged as before", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `cd /repo && ${READING}`), false)
})

test("a reading the gate cannot read from the command leaves the further commands on the state before it", async () => {
  const engine = await unreadSession()
  assert.equal(await allowed(engine, `rattorney request reading --session ${SESSION} --json "$(cat reading.json)" && touch x`), false)
})

test("the read budget charges nothing for the reading and judges the further commands after it (SRQ-RAT-140)", async () => {
  const engine = await unreadSession()
  const budget = createReadBudgetTool({ engine, limit: 1 })
  const adapter = createClaudeCodeAdapter()
  const runShell = async (command: string): Promise<boolean> => {
    const before = await runHook({
      adapter,
      tools: [budget],
      payload: {
        hook_event_name: "PreToolUse",
        session_id: SESSION,
        tool_name: "Bash",
        tool_input: { command },
      },
    })
    if (JSON.stringify(before.answer ?? "").includes('"permissionDecision":"deny"')) return true
    await runHook({
      adapter,
      tools: [budget],
      payload: {
        hook_event_name: "PostToolUse",
        session_id: SESSION,
        tool_name: "Bash",
        tool_input: { command },
        tool_response: { text: "ok" },
      },
    })
    return false
  }

  for (let i = 0; i < 3; i++) assert.equal(await runShell(`${READING} 2>&1 | grep ok`), false)
  assert.equal(await runShell(`rattorney request status --session ${SESSION} >/dev/null`), false, "a redirect reads nothing")
  assert.equal(await runShell(`rattorney request status --session ${SESSION} | head -3`), false, "the first read of the budget")
  assert.equal(await runShell(`rattorney request status --session ${SESSION} | head -3`), true, "the read past the limit")
})

test("the rattorney request command ends at the first operator or redirect outside its quotes", () => {
  assert.deepEqual(splitRequestChain(`${READING} 2>&1 | grep ok`)?.rest, "true 2>&1 | grep ok")
  assert.equal(splitRequestChain(READING)?.rest, "")
  assert.equal(splitRequestChain(`${READING} | grep ok`)?.words[2], "reading")
  assert.equal(splitRequestChain(`cd x && ${READING}`), undefined)
  assert.equal(splitRequestChain(`rattorney request reading --json "$(cat f)"`), undefined)
})

test("the refusal of a reading behind a cd names the shape that passes", async () => {
  const engine = await unreadSession()
  const gate = await engine.checkGate({ session: SESSION, tool: "bash", input: { command: `cd /repo && ${READING}` } })
  assert.equal(gate.allowed, false)
  assert.match(gate.reason ?? "", /run `rattorney request reading \.\.\.` as a command of its own, first, without a `cd` before it/)
  const plain = await engine.checkGate({ session: SESSION, tool: "bash", input: { command: "touch x" } })
  assert.doesNotMatch(plain.reason ?? "", /without a `cd`/)
})
}
