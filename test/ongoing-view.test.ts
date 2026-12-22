import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, buildOngoingView, type MessageRecord } from "../src/index.js"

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
