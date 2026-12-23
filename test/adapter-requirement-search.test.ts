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

test("a tracked write in a workspace that registers requirements waits for a requirement lookup while reading passes freely", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-requirements-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  mkdirSync(join(tmp, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(tmp, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({
      system: { id: "rattorney", prefix: "RAT" },
      coverage: { tracked_impl: ["src"] },
      links: [{ srq: "SRQ-RAT-015", impl: ["src/core/req.ts"], tests: ["test/req.test.ts"] }],
    }, null, 2) + "\n",
  )

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, requirementProjectsFor(tmp))
  const tool = createSessionContractTool({ engine, store, defaultCwd: tmp, publishContract: async () => {} })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_r",
    repoRoot: tmp,
    warn: () => {},
  }

  const task = [{ "requested-action": "bind the requirements", "expected-result": "the write succeeds" }]

  // 1. Reading passes without requiring a pre-reading search.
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
  const accepted = await callMcp(deps, "read_request", { session: "ses_r", requests: task })
  assert.match(accepted, /reading is on record/)

  // 2. Writing a test file (evidence) passes without a lookup.
  const testWrite = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_r",
    tool: "edit_file",
    path: join(tmp, "test/req.test.ts"),
  })
  assert.equal(testWrite.length, 0, "test files are ungated")

  // 3. Writing a tracked implementation file without a lookup is refused, naming linked SRQs and commands.
  const refusedWrite = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_r",
    tool: "edit_file",
    path: join(tmp, "src/core/req.ts"),
  })
  assert.equal(refusedWrite[0]?.kind, "refuse")
  const reason = refusedWrite[0]?.kind === "refuse" ? refusedWrite[0].reason : ""
  assert.match(reason, /SRQ-RAT-015/)
  assert.match(reason, /reqcoon show/)
  assert.match(reason, /reqcoon search --project rattorney/)

  // 4. After running a requirement lookup, writing the tracked file passes.
  await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_r",
    tool: "bash",
    command: "reqcoon search --project rattorney requirement",
  })
  const allowedWrite = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_r",
    tool: "edit_file",
    path: join(tmp, "src/core/req.ts"),
  })
  assert.equal(allowedWrite.length, 0, "tracked write passes after lookup")

  // 5. A new unrelated request on an unedited tracked file requires a fresh lookup.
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
  await callMcp(deps, "read_request", { session: "ses_r", requests: task })
  const refusedAgain = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_r",
    tool: "edit_file",
    path: join(tmp, "src/core/other.ts"),
  })
  assert.equal(refusedAgain[0]?.kind, "refuse")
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
