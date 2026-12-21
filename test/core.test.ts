import test from "node:test"
import assert from "node:assert/strict"
import {
  MemoryStore,
  RequestContractEngine,
  STATE_ACCEPTED,
  STATE_BLOCKED,
  STATE_COMPLETE,
  STATE_QUESTION,
  STATE_READING,
  STATE_REPORTED,
  STATE_SUPERSEDED,
  STATE_UNVALIDATED,
  STATE_VALIDATED,
  STATE_WORKING,
  commandChangesSomething,
  isRattorneySelfCommand,
  toolChangesSomething,
} from "../src/index.js"
import { askedQuestionsOf } from "../src/core/questions.js"
import { TEST_PROJECTS } from "./projects.js"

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
    "self-disclosure": "Simon wants a quick readiness check.",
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

test("two clarification rounds: the successor continues the one Simon answered, and both rounds stay on record in order", async () => {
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

  // Simon's answer leaves it open: the successor request continues the first one and asks again.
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

  // Simon answers again: the second round is concluded, the work is validated, the record reports.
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
