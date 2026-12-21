import test from "node:test"
import assert from "node:assert/strict"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  requirementProjectsFor,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )) as JsonRpcResponse
  if (res.error) return res.error.message
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  return result.content?.[0]?.text ?? ""
}

test("a reading in a workspace that registers requirements waits for the requirement search", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirements-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // The workspace registers its requirements in Reqcoon.
  mkdirSync(join(tmp, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(tmp, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({ system: { id: "rattorney", prefix: "RAT" } }, null, 2) + "\n",
  )

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, requirementProjectsFor(tmp))
  const tool = createSessionContractTool({ engine, store, defaultCwd: tmp })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_r",
    repoRoot: tmp,
    warn: () => {},
  }

  const task = [{ "requested-action": "bind the requirements", "expected-result": "the reading is on record" }]

  // 1. No search ran in this turn: the reading is refused, and the refusal names the way out.
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_r",
    prompt: "Bind the requirements.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const refused = await callMcp(deps, "read_request", { session: "ses_r", requests: task })
  assert.match(refused, /no requirement search ran/)
  assert.match(refused, /reqcoon search/)
  assert.match(refused, /reqcoon show/)

  // 2. The search ran: the reading is on record, with the requirements it cites.
  await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_r",
    tool: "bash",
    command: "reqcoon search --project rattorney requirement",
  })
  const accepted = await callMcp(deps, "read_request", {
    session: "ses_r",
    requests: [{ ...task[0], requirements: ["SRQ-RAT-015"] }],
  })
  assert.match(accepted, /reading is on record/)
  const records = await store.listMessagesBySession("ses_r")
  assert.deepEqual(records[records.length - 1].requests[0].reading?.requirements, [
    { project: "rattorney", srqs: ["SRQ-RAT-015"] },
  ])

  // 3. A search that found nothing that governs the work is an answer: the reading is
  //    accepted without a single requirement.
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_empty",
    prompt: "Nothing governs this.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_empty",
    tool: "bash",
    command: "reqcoon search --project rattorney nothing",
  })
  const withoutRequirements = await callMcp(deps, "read_request", {
    session: "ses_empty",
    requests: [{ "requested-action": "do it anyway", "expected-result": "done" }],
  })
  assert.match(withoutRequirements, /reading is on record/)

  // 4. A chat message raises no task and asks for no work: it passes without a search.
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_chat",
    prompt: "Just a question.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const chat = await callMcp(deps, "read_request", {
    session: "ses_chat",
    facts: "A question about the record.",
    chat: "no task - read-only",
  })
  assert.match(chat, /reading is on record/)

  // 5. A new message of Simon opens the question again: the search of the last turn says
  //    nothing about the requirements of this one.
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_r",
    prompt: "And now something else.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const refusedAgain = await callMcp(deps, "read_request", { session: "ses_r", requests: task })
  assert.match(refusedAgain, /no requirement search ran/)
})

test("a workspace that registers no requirements is never asked for a search", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-plain-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({ engine, store, defaultCwd: tmp })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_plain",
    repoRoot: tmp,
    warn: () => {},
  }

  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_plain",
    prompt: "Work here.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  const read = await callMcp(deps, "read_request", {
    session: "ses_plain",
    requests: [{ "requested-action": "work", "expected-result": "worked" }],
  })
  assert.match(read, /reading is on record/)
})

test("open requests keep the question that waits for an answer visible across later messages", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-question-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({ engine, store, defaultCwd: tmp })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_qa",
    repoRoot: tmp,
    warn: () => {},
  }

  // The first message raises a request that the agent cannot read two ways.
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_qa",
    prompt: "Raise the timeout.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await callMcp(deps, "read_request", {
    session: "ses_qa",
    requests: [
      {
        "requested-action": "raise the timeout",
        "expected-result": "the timeout is 30s",
        ambiguity: { text: "which timeout", verdict: "blocking" },
      },
    ],
  })
  await callMcp(deps, "clarify_request", { session: "ses_qa", questions: ["Which timeout?"] })

  // Simon writes about something else: the question of the earlier request stays visible.
  await tool.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_qa",
    prompt: "Something else.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await callMcp(deps, "read_request", {
    session: "ses_qa",
    requests: [{ "requested-action": "something else", "expected-result": "it is done" }],
  })
  const open = await callMcp(deps, "list_open_requests", { session: "ses_qa" })
  assert.match(open, /Which timeout\?/)
})
