import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSessionContractTool,
  decideWriteGate,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type MessageRecord,
  type RattorneyMcpDeps,
} from "../src/index.js"

/**
 * D12: a message that was recorded as read-only (chat-only) raises no work.
 *
 * Nothing may be changed on such a message until the agent records a request for it -
 * the upgrade of a chat note into a request needs no approval of the user.
 */

test("a chat-only message refuses a mutating write and names the way out (D12)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_ro", prompt: "What does X do?" })
  const read = await engine.recordReading({
    session: "ses_ro",
    facts: "A question about X.",
    chat: "no task - read-only",
  })
  assert.equal(read.ok, true)
  assert.equal(read.record?.requests.length, 0)

  const gate = await engine.checkGate({ session: "ses_ro", tool: "write", input: { filePath: "/repo/a.ts" }, toolStyle: "tools" })
  assert.equal(gate.allowed, false)
  assert.match(gate.reason ?? "", /read-only/)
  assert.match(gate.reason ?? "", /read_request/)
  assert.match(gate.reason ?? "", /no approval from the user is needed/)
  assert.match(gate.reason ?? "", /D12/)
})

test("a mutating shell call is refused on a chat-only message (D12)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_sh", prompt: "What does X do?" })
  await engine.recordReading({ session: "ses_sh", chat: "no task - read-only" })

  const gate = await engine.checkGate({ session: "ses_sh", tool: "shell", input: { command: "rm -rf build" }, toolStyle: "tools" })
  assert.equal(gate.allowed, false)
  assert.match(gate.reason ?? "", /read_request/)
})

test("read-only tools stay allowed on a chat-only message (D12)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_read", prompt: "What does X do?" })
  await engine.recordReading({ session: "ses_read", chat: "no task - read-only" })

  const gate = await engine.checkGate({ session: "ses_read", tool: "read", input: { filePath: "/repo/a.ts" }, toolStyle: "tools" })
  assert.equal(gate.allowed, true)
})

test("upgrading the chat-only record to a request unblocks the write (D12)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_up", prompt: "What does X do?" })
  await engine.recordReading({ session: "ses_up", chat: "no task - read-only" })

  const blocked = await engine.checkGate({ session: "ses_up", tool: "write", input: { filePath: "/repo/a.ts" }, toolStyle: "tools" })
  assert.equal(blocked.allowed, false)

  const upgraded = await engine.recordReading({
    session: "ses_up",
    requests: [{ "requested-action": "document X", "expected-result": "X is documented" }],
  })
  assert.equal(upgraded.ok, true)
  assert.equal(upgraded.record?.requests.length, 1)
  assert.equal(upgraded.record?.message?.chat, undefined)

  const gate = await engine.checkGate({ session: "ses_up", tool: "write", input: { filePath: "/repo/a.ts" }, toolStyle: "tools" })
  assert.equal(gate.allowed, true)
})

test("an earlier request waiting on a blocking question does not unblock writes on a chat-only message (D12, D17, D19)", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  await engine.recordPrompt({ session: "ses_open", prompt: "Add the feature." })
  const first = await engine.recordReading({
    session: "ses_open",
    requests: [{ "requested-action": "add the feature", "expected-result": "the feature works" }],
  })
  assert.equal(first.ok, true)
  const requestId = first.raisedIds![0]
  // The question waits for the answer of the user: the request stays open and blocked.
  const asked = await engine.recordQuestion({ session: "ses_open", requestId, question: "Which variant?" })
  assert.equal(asked.ok, true)

  await engine.recordPrompt({ session: "ses_open", prompt: "Any news?" })
  const chat = await engine.recordReading({ session: "ses_open", chat: "no task - read-only" })
  assert.equal(chat.ok, true)

  const gate = await engine.checkGate({ session: "ses_open", tool: "write", input: { filePath: "/repo/a.ts" }, toolStyle: "tools" })
  assert.equal(gate.allowed, false)
  assert.match(gate.reason ?? "", /read-only/)

  // The chat note concluded nothing: the earlier blocked request stays open.
  const records = await store.listMessagesBySession("ses_open")
  const earlier = records.find((r) => r.id === first.record!.id)
  assert.equal(earlier?.requests[0].decision, undefined)
})

test("openRequestCoversWork allows only an unblocked in-flight earlier request (D12)", () => {
  const chatRecord: MessageRecord = {
    id: "m2",
    schemaVersion: 2,
    type: "message",
    session: "ses_cov",
    prompt: "Just checking",
    received: "2026-12-07T07:00:00Z",
    stamp: "2026-12-07T07-00-00-000Z",
    updatedAt: "2026-12-07T07:00:00Z",
    message: { chat: "no task - read-only" },
    requests: [],
    state: "working",
  }
  const baseEarlier = (req: MessageRecord["requests"][number]): MessageRecord => ({
    id: "m1",
    schemaVersion: 2,
    type: "message",
    session: "ses_cov",
    prompt: "Do X",
    received: "2026-12-07T06:59:00Z",
    stamp: "2026-12-07T06-59-00-000Z",
    updatedAt: "2026-12-07T06:59:00Z",
    requests: [req],
    state: "working",
  })

  // Unblocked in-flight request keeps writes alive.
  const inFlight = decideWriteGate({
    record: chatRecord,
    earlierRecords: [baseEarlier({ id: "m1_r1", state: "open" })],
    tool: "write",
    input: { filePath: "/repo/a.ts" },
    toolStyle: "tools",
  })
  assert.equal(inFlight.allowed, true)

  // Unasked blocking ambiguity must NOT unblock writes.
  const blockingAmbiguity = decideWriteGate({
    record: chatRecord,
    earlierRecords: [
      baseEarlier({
        id: "m1_r1",
        state: "open",
        reading: { ambiguity: { text: "which target?", verdict: "blocking" } },
      }),
    ],
    tool: "write",
    input: { filePath: "/repo/a.ts" },
    toolStyle: "tools",
  })
  assert.equal(blockingAmbiguity.allowed, false)

  // Validated judgement-needed request must NOT unblock writes on a read-only chat message.
  const judgement = decideWriteGate({
    record: chatRecord,
    earlierRecords: [
      baseEarlier({
        id: "m1_r1",
        state: "open",
        validation: { verdict: "judgement-needed", evidence: "needs check" },
      }),
    ],
    tool: "write",
    input: { filePath: "/repo/a.ts" },
    toolStyle: "tools",
  })
  assert.equal(judgement.allowed, false)
})

test("the session contract tool refuses the write of a chat-only message and allows it after the upgrade (D12)", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-read-only-gate-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({ engine, store, defaultCwd: tmp })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_gate",
    warn: () => {},
  }

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_gate",
    prompt: "What does X do?",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "read_request", arguments: { facts: "A question.", chat: "no task - read-only" } },
    },
    deps,
  )

  const refused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_gate",
    tool: "write",
    path: join(tmp, "a.txt"),
  })
  assert.equal(refused.length, 1)
  assert.equal(refused[0].kind, "refuse")
  if (refused[0].kind === "refuse") {
    assert.match(refused[0].reason, /read_request/)
    assert.match(refused[0].reason, /read-only/)
  }

  // The upgrade of the chat note into a request unblocks the write at once.
  await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: { requests: [{ "requested-action": "write a.txt", "expected-result": "a.txt exists" }] },
      },
    },
    deps,
  )
  const allowed = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_gate",
    tool: "write",
    path: join(tmp, "a.txt"),
  })
  assert.deepEqual(allowed, [])
})
