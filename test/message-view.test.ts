import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import type { MessageOrigin } from "../src/core/model.js"
import { requestToolSchema, runRequestTool } from "../src/adapters/request-tool-core.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { buildOngoingView, type MessageRecord } from "../src/index.js"

// --- message-view.test.ts ---
{
const SESSION = "ses_views"
const IDE = "claude-code"
const PROMPTS: Array<{ text: string; origin: MessageOrigin }> = [
  { text: "first: fix the resolver", origin: "user" },
  { text: "probe: are you there?", origin: "program" },
  { text: "second: and the tests\nwith a second line", origin: "user" },
  { text: "wakeup: the build is done", origin: "program" },
]
const OPTIONS = ["fields", "sources", "reading", "history", "all-origins", "full"] as const

async function setup() {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  for (const [n, prompt] of PROMPTS.entries()) {
    await engine.recordPrompt({
      session: SESSION,
      prompt: prompt.text,
      origin: prompt.origin,
      ide: IDE,
      fields: { promptId: `p${n + 1}`, cwd: "/repo" },
      sources: { promptId: { ide: IDE, field: "prompt_id" }, cwd: { ide: IDE, field: "cwd" } },
    })
    // The id of a message carries its stamp: two prompts in one millisecond would share it.
    await sleep(3)
  }
  const host = { engine, store, session: SESSION }
  const cli = async (...args: string[]) => runCliCapture(["request", ...args], store)
  const tool = async (args: Record<string, unknown>) => runRequestTool("list_session_requests", args, host)
  return { store, engine, host, cli, tool }
}

test("the messages of a session answer with the full text of the governing message and nothing else", async () => {
  const { cli, tool } = await setup()
  const out = await cli("session", "--session", SESSION)
  assert.equal(out.code, 0)
  assert.equal(out.out, `${PROMPTS[2].text}\n`)
  assert.equal(await tool({}), PROMPTS[2].text)
})

test("each option adds exactly the part it names", async () => {
  const { cli } = await setup()
  const view = async (...options: string[]) =>
    parseMarkedJson((await cli("session", "--session", SESSION, ...options.map((o) => `--${o}`))).out).messages as Array<
      Record<string, unknown>
    >

  const fields = await view("fields")
  assert.deepEqual(fields.map((m) => m.text), [PROMPTS[2].text])
  assert.deepEqual(Object.keys(fields[0]).sort(), ["fields", "id", "ide", "index", "origin", "text"])
  assert.deepEqual(fields[0].fields, { promptId: "p3", cwd: "/repo" })
  assert.equal(fields[0].index, 3)

  const sources = await view("sources")
  assert.deepEqual(Object.keys(sources[0]).sort(), ["fields", "id", "ide", "index", "origin", "sources", "text"])
  assert.deepEqual(sources[0].sources, { promptId: { ide: IDE, field: "prompt_id" }, cwd: { ide: IDE, field: "cwd" } })

  const history = await view("history")
  assert.deepEqual(history.map((m) => m.text), [PROMPTS[0].text, PROMPTS[2].text])
  assert.deepEqual(Object.keys(history[0]).sort(), ["id", "text"])

  const allOrigins = await view("all-origins")
  assert.deepEqual(allOrigins.map((m) => m.text), [PROMPTS[2].text, PROMPTS[3].text])

  const both = await view("history", "all-origins")
  assert.deepEqual(both.map((m) => m.text), PROMPTS.map((p) => p.text))

  const full = await view("full")
  assert.deepEqual(full.map((m) => m.text), PROMPTS.map((p) => p.text))
  assert.ok(full.every((m) => m.sources && m.fields && m.origin && m.index && m.state && Array.isArray(m.requests)))
})

test("the reading option adds message reading and requests on both CLI and tool", async () => {
  const { cli, tool, engine } = await setup()
  await engine.recordReading({
    session: SESSION,
    facts: "Two unit tests fail on main.",
    "self-disclosure": "The developer values thorough test coverage.",
    requests: [
      {
        title: "Fix tests",
        "requested-action": "fix the failing tests",
        "expected-result": "all tests pass",
        "higher-goal": "keep CI green",
      },
    ],
  })

  const cliOut = parseMarkedJson((await cli("session", "--session", SESSION, "--reading")).out)
  const toolOut = parseMarkedJson(await tool({ reading: true }))
  assert.deepEqual(toolOut, cliOut)
  assert.equal(cliOut.messages.length, 1)
  const msg = cliOut.messages[0]
  assert.deepEqual(Object.keys(msg).sort(), ["id", "message", "requests", "state", "text"])
  assert.equal(msg.state, "working")
  assert.equal(msg.message.facts, "Two unit tests fail on main.")
  assert.equal(msg.message["self-disclosure"], "The developer values thorough test coverage.")
  assert.equal(msg.requests.length, 1)
  assert.equal(msg.requests[0].reading["higher-goal"], "keep CI green")
})

test("the tools carry the options under the names of the command line and answer the same", async () => {
  const { cli, tool } = await setup()
  const properties = (requestToolSchema("list_session_requests") as { properties: Record<string, unknown> }).properties
  for (const option of OPTIONS) {
    assert.deepEqual(properties[option], { type: "boolean" }, `the tool declares ${option}`)
    const fromCli = parseMarkedJson((await cli("session", "--session", SESSION, `--${option}`)).out)
    const fromTool = parseMarkedJson(await tool({ [option]: true }))
    assert.deepEqual(fromTool, fromCli, `--${option} answers the same on both interfaces`)
  }
})

test("a session without a message answers that no message is on record", async () => {
  const { cli } = await setup()
  const out = await cli("session", "--session", "ses_empty")
  assert.equal(out.code, 0)
  assert.match(out.out, /No message is on record for the session "ses_empty"/)
})

test("a request command answers with the ids and the states of the message and of its requests", async () => {
  const { cli, store } = await setup()
  const secretText = "the text of a prompt that must stay out of the answer"
  const prompted = await cli("prompt", "--session", "ses_ack", "--text", secretText)
  const reading = await cli(
    "reading",
    "--session",
    "ses_ack",
    "--json",
    JSON.stringify({
      facts: `observed context: ${secretText}`,
      requests: [{ "requested-action": `handle ${secretText}`, "expected-result": "done" }],
    }),
  )
  const requestId = parseMarkedJson(reading.out).raisedIds[0] as string
  const question = await cli("clarify", "--session", "ses_ack", "--request", requestId, "--question", "which resolver?")
  const validation = await cli(
    "validation",
    "--session",
    "ses_ack",
    "--request",
    requestId,
    "--verdict",
    "completed",
    "--expected-result",
    "done",
    "--evidence",
    "seen",
  )
  const response = await cli("response", "--session", "ses_ack", "--text", secretText)

  const [record] = await store.listMessagesBySession("ses_ack")
  for (const [name, out] of Object.entries({ prompted, reading, question, validation, response })) {
    assert.ok(!out.out.includes(secretText), `${name} leaves the text of the message out`)
    const answer = parseMarkedJson(out.out)
    assert.equal(answer.record.id, record.id, `${name} names the message`)
    assert.deepEqual(Object.keys(answer.record).sort(), ["id", "requests", "state"], `${name} answers ids and states`)
    for (const request of answer.record.requests) assert.deepEqual(Object.keys(request).sort(), ["id", "state"])
  }
  assert.deepEqual(parseMarkedJson(reading.out).record.requests, [{ id: requestId, state: "open" }])
})

test("program-only history keeps the governing prompt and full includes earlier programs", async () => {
  const { engine, tool } = await setup()
  const session = "programs"
  await engine.recordPrompt({ session, prompt: "start", origin: "program" })
  await sleep(3)
  await engine.recordPrompt({ session, prompt: "finish", origin: "program" })
  const history = parseMarkedJson(await tool({ session, history: true }))
  assert.deepEqual(history.messages.map((m: { text: string }) => m.text), ["finish"])
  const full = parseMarkedJson(await tool({ session, full: true }))
  assert.deepEqual(full.messages.map((m: { text: string }) => m.text), ["start", "finish"])
})

test("tool acknowledgements include the current states without the prompt or reading", async () => {
  const { host, engine } = await setup()
  const secretText = "private prompt content"
  await engine.recordPrompt({ session: SESSION, prompt: secretText, origin: "unknown" })
  const steps = [
    [
      "read_request",
      {
        facts: `observed context: ${secretText}`,
        requests: [{ "requested-action": `handle ${secretText}`, "expected-result": "done" }],
      },
    ],
    ["clarify_request", { question: "which resolver?" }],
    ["validate_request", { verdict: "completed", "expected-result": "done", evidence: "verified" }],
  ] as const
  for (const [name, args] of steps) {
    const answer = await runRequestTool(name, args, host)
    const record = await engine.governingRecord(SESSION)
    assert.ok(record)
    assert.equal(record.requests.length, 1)
    assert.ok(!answer.includes(secretText), name)
    const line = answer.split("\n").find((part) => part.startsWith("{"))
    assert.ok(line, answer)
    assert.deepEqual(JSON.parse(line), {
      id: record.id,
      state: record.state,
      requests: record.requests.map(({ id, state }) => ({ id, state })),
    })
  }
})
}

// --- ongoing-view.test.ts ---
{
/**
 * The ongoing work of `rattorney`, reduced to what Reqcoon shows.
 *
 * The reduction is the boundary of the read-only access: the texts of the messages, the
 * decisions, the validations and the questions stay in the service. What leaves is the work
 * in flight - which request of which session works on which requirement, and since when.
 * Proves TST-RAT-121 — the system requirements whose proof this suite carries.
 */

/** One message record of `rattorney` with one request inside. */
function messageRecord(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "msg:2026-11-30T10-00-00-000Z:ses_alpha",
    schemaVersion: 1,
    type: "message",
    session: "ses_alpha",
    branch: "session/alpha",
    received: "2026-11-30T10:00:00.000Z",
    stamp: "2026-11-30T10-00-00-000Z",
    state: "working",
    prompt: "the text of the message stays in the service",
    paths: ["src/a.ts"],
    message: { facts: "the facts stay in the service" },
    requests: [
      {
        id: "2026-11-30T10-00-00-000Z_r1",
        state: "open",
        reading: {
          title: "Show the ongoing work",
          "requested-action": "read the records of rattorney",
          "expected-result": "the Cockpit shows the work in flight",
          requirements: [{ project: "alpha", prqs: ["PRQ-001"], ucs: ["UC-001"], srqs: ["SRQ-ALP-001"] }],
        },
      },
    ],
    updatedAt: "2026-11-30T10:00:00.000Z",
    ...overrides,
  }
}

test("the view holds the request in flight with its phase and its requirements", async () => {
  const store = new MemoryStore()
  await store.putMessage(messageRecord())
  const view = await buildOngoingView(store)

  assert.equal(view.records.length, 1)
  const record = view.records[0]
  assert.ok(record, "the record of the session is in the view")
  assert.equal(record.id, "msg:2026-11-30T10-00-00-000Z:ses_alpha")
  assert.equal(record.session, "ses_alpha")
  assert.equal(record.branch, "session/alpha")
  assert.equal(record.receivedAt, "2026-11-30T10:00:00.000Z")
  assert.deepEqual(record.paths, ["src/a.ts"])

  assert.equal(record.requests.length, 1)
  const request = record.requests[0]
  assert.ok(request, "the request is in the view")
  assert.equal(request.id, "2026-11-30T10-00-00-000Z_r1")
  assert.equal(request.title, "Show the ongoing work")
  assert.equal(request.phase, "working")
  assert.deepEqual(request.requirements, [
    { project: "alpha", prqs: ["PRQ-001"], ucs: ["UC-001"], srqs: ["SRQ-ALP-001"] },
  ])
})

test("a concluded request is no work in flight", async () => {
  const store = new MemoryStore()
  await store.putMessage(
    messageRecord({
      state: "accepted",
      requests: [
        {
          id: "2026-11-30T10-00-00-000Z_r1",
          state: "accepted",
          decision: { kind: "accepted", at: "2026-11-30T11:00:00.000Z" },
          reading: { title: "Show the ongoing work" },
        },
      ],
    }),
  )
  const view = await buildOngoingView(store)
  assert.equal(view.records.length, 0)
})

test("a request of a concluded state is no work in flight either", async () => {
  const store = new MemoryStore()
  await store.putMessage(
    messageRecord({
      requests: [
        { id: "r-superseded", state: "superseded", reading: { title: "Superseded" } },
      ],
    }),
  )
  const view = await buildOngoingView(store)
  assert.equal(view.records.length, 0)
})

test("the phase of a request says where the work stands", async () => {
  const store = new MemoryStore()
  await store.putMessage(
    messageRecord({
      requests: [
        {
          id: "r-blocked",
          state: "open",
          reading: { title: "Blocked", ambiguity: { text: "which one?", verdict: "blocking" } },
        },
        { id: "r-question", state: "open", reading: { title: "Question" }, awaiting: "which one?" },
        { id: "r-validated", state: "open", reading: { title: "Validated" }, validation: { verdict: "completed" } },
        { id: "r-unvalidated", state: "open", reading: { title: "Unvalidated" } },
        { id: "r-reading", state: "open" },
      ],
      response: "the answer of the agent",
    }),
  )
  const view = await buildOngoingView(store)
  const phases = Object.fromEntries((view.records[0]?.requests ?? []).map((r) => [r.id, r.phase]))
  assert.deepEqual(phases, {
    "r-blocked": "blocked",
    "r-question": "question",
    "r-validated": "validated",
    "r-unvalidated": "unvalidated",
    "r-reading": "reading",
  })
})

test("a request that waits for an answer is a question, even when it is blocked", async () => {
  const store = new MemoryStore()
  await store.putMessage(
    messageRecord({
      requests: [
        {
          id: "r-both",
          state: "open",
          reading: { title: "Both", ambiguity: { text: "which one?", verdict: "blocking" } },
          awaiting: ["which one?"],
        },
      ],
    }),
  )
  const view = await buildOngoingView(store)
  assert.equal(view.records[0]?.requests[0]?.phase, "question")
})

test("the texts of the messages do not leave the service", async () => {
  const store = new MemoryStore()
  await store.putMessage(
    messageRecord({
      prompt: "the prompt of the user",
      response: "the answer of the agent",
      message: { facts: "the facts of the user" },
      requests: [
        {
          id: "r1",
          state: "open",
          reading: {
            title: "Show the ongoing work",
            "requested-action": "read the records of rattorney",
            "expected-result": "the Cockpit shows the work in flight",
            ambiguity: { text: "the question of the agent", verdict: "blocking" },
          },
        },
      ],
    }),
  )
  const view = await buildOngoingView(store)
  const text = JSON.stringify(view)
  const secrets = [
    "the prompt of the user",
    "the answer of the agent",
    "the facts of the user",
    "the question of the agent",
    "read the records of rattorney",
    "the Cockpit shows the work in flight",
  ]
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `"${secret}" must not leave the service`)
  }
})

test("the view names the time of the data", async () => {
  const view = await buildOngoingView(new MemoryStore())
  assert.match(view.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.deepEqual(view.tasks, [])
})

test("SRQ-RAT-003: ongoing view includes unfinished non-audit-plans tasks without exposing bodies", async () => {
  const store = new MemoryStore()
  const baseTask = {
    schemaVersion: 1 as const,
    type: "task" as const,
    blockedBy: [],
    verification: [],
    notes: [{ at: "2026-12-22T10:00:00.000Z", text: "private handoff note" }],
    commits: [],
    requestIds: [],
    createdAt: "2026-12-22T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
  }
  await store.putTask({
    ...baseTask,
    id: "task:open-feature",
    title: "Secret title that stays in service",
    body: "Secret task body that must never leave /read/ongoing",
    project: "alpha",
    status: "open",
    requirements: [{ project: "alpha", prqs: ["PRQ-ALP-001"], ucs: [], srqs: ["SRQ-ALP-002"] }],
  })
  await store.putTask({
    ...baseTask,
    id: "task:audit-plan-ignored",
    title: "audit SRQ-ALP-003 · 1000 tokens · deadbeef",
    body: "audit body",
    project: "alpha",
    chain: "audit-plans",
    status: "open",
    requirements: [{ project: "alpha", prqs: [], ucs: [], srqs: ["SRQ-ALP-003"] }],
  })
  await store.putTask({
    ...baseTask,
    id: "task:resolved-ignored",
    title: "Resolved task",
    body: "done",
    project: "alpha",
    status: "resolved",
    requirements: [{ project: "alpha", prqs: [], ucs: [], srqs: ["SRQ-ALP-004"] }],
  })
  const view = await buildOngoingView(store)
  assert.equal(view.tasks.length, 1)
  assert.deepEqual(view.tasks[0], {
    id: "task:open-feature",
    project: "alpha",
    status: "open",
    requirements: [{ project: "alpha", prqs: ["PRQ-ALP-001"], ucs: [], srqs: ["SRQ-ALP-002"] }],
  })
  const serialized = JSON.stringify(view)
  assert.ok(!serialized.includes("Secret task body"))
  assert.ok(!serialized.includes("Secret title"))
  assert.ok(!serialized.includes("private handoff note"))
})
}
