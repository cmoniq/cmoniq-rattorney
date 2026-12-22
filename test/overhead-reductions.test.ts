import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"
import { isRizzstructionsActive, standaloneContractCueText } from "../src/adapters/contract-publisher.js"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type RattorneyMcpDeps,
} from "../src/index.js"

function parseAckJson(text: string): Record<string, unknown> {
  const lines = text.trim().split("\n")
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>
}

function makeDeps(overrides: Partial<RattorneyMcpDeps> = {}): RattorneyMcpDeps {
  const store = new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_overhead",
    warn: () => {},
    ...overrides,
  }
}

test("standalone UserPromptSubmit cue fires only on user prompts when rizzstructions is absent", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rat-rizz-state-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const env = { RIZZSTRUCTIONS_STATE_DIR: stateDir }

  assert.equal(isRizzstructionsActive(env), false)

  // Live service.json PID marks rizzstructions active (unless explicitly silenced).
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:9999", pid: process.pid }))
  assert.equal(isRizzstructionsActive(env), true)
  assert.equal(isRizzstructionsActive({ ...env, RATTORNEY_CONTRACT_PUBLISH: "off" }), false)

  // Dead PID is treated as absent.
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:9999", pid: 99999999 }))
  assert.equal(isRizzstructionsActive(env), false)

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const standalone = createSessionContractTool({
    engine,
    store,
    standaloneContractCue: () => !isRizzstructionsActive(env),
  })

  const userActions = await standalone.handle({
    kind: "prompt",
    ide: "claude-code",
    sessionId: "ses_cue_1",
    prompt: "add feature",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.deepEqual(userActions, [{ kind: "say", text: standaloneContractCueText("ses_cue_1") }])
  assert.match(standaloneContractCueText("ses_cue_1"), /read_request/)
  assert.match(standaloneContractCueText("ses_cue_1"), /validate_request/)
  assert.match(standaloneContractCueText("ses_cue_1"), /omit prompt/i)

  // Program prompts never emit the standalone cue.
  const progActions = await standalone.handle({
    kind: "prompt",
    ide: "claude-code",
    sessionId: "ses_cue_1",
    prompt: "<task-notification>done</task-notification>",
    origin: "program",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.deepEqual(progActions, [])

  // With rizzstructions active, no duplicate cue is emitted.
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:9999", pid: process.pid }))
  const quietActions = await standalone.handle({
    kind: "prompt",
    ide: "claude-code",
    sessionId: "ses_cue_2",
    prompt: "add another feature",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.deepEqual(quietActions, [])
})

test("MCP tools/list hides create_session_worktree and focus_work when unavailable and shows them when enabled", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-mcp-filter-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const emptyRepo = join(scratch, "plain-repo")
  const worktreeRepo = join(scratch, "wt-repo")
  const catalogDir = join(scratch, "focus-state")
  mkdirSync(emptyRepo, { recursive: true })
  mkdirSync(join(worktreeRepo, ".rattorney"), { recursive: true })
  writeFileSync(join(worktreeRepo, ".rattorney", "worktree.json"), "{}\n", "utf8")

  const envWithoutCatalog = { CMONIQ_WORK_FOCUS_STATE_DIR: catalogDir }

  // Default standalone repo without worktrees feature, worktree.json, or ability catalog: both hidden.
  const plainList = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    makeDeps({ repoRoot: emptyRepo, env: envWithoutCatalog }),
  )
  const plainNames = (plainList?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)
  assert.equal(plainNames.includes("create_session_worktree"), false)
  assert.equal(plainNames.includes("focus_work"), false)
  assert.equal(plainNames.includes("read_request"), true)

  // Repo declaring .rattorney/worktree.json exposes create_session_worktree even with global worktrees=false.
  const wtList = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    makeDeps({ repoRoot: worktreeRepo, env: envWithoutCatalog }),
  )
  const wtNames = (wtList?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)
  assert.equal(wtNames.includes("create_session_worktree"), true)
  assert.equal(wtNames.includes("focus_work"), false)

  // Global worktrees=true plus ability catalog exposes both tools.
  writeAbilityCatalog(["domain:general-development"], envWithoutCatalog)
  const fullList = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    makeDeps({ repoRoot: emptyRepo, features: { worktrees: true }, env: envWithoutCatalog }),
  )
  const fullNames = (fullList?.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)
  assert.equal(fullNames.includes("create_session_worktree"), true)
  assert.equal(fullNames.includes("focus_work"), true)
})

test("validate_request supports batch validations[] in one call while keeping single-item calls compatible", async () => {
  const deps = makeDeps()
  await deps.engine.recordPrompt({ session: "ses_overhead", prompt: "implement A, B, and C" })

  const readRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session: "ses_overhead",
          requests: [
            { "requested-action": "Do A", "expected-result": "A passes" },
            { "requested-action": "Do B", "expected-result": "B passes" },
            { "requested-action": "Do C", "expected-result": "C passes" },
          ],
        },
      },
    },
    deps,
  )
  const readText = (readRes?.result as { content: Array<{ text: string }> }).content[0].text
  const readPayload = parseAckJson(readText) as { requests: Array<{ id: string }> }
  const [r1, r2, r3] = readPayload.requests.map((r) => r.id)

  // Refuses mixing top-level verdict with validations[] and empty batches.
  const mixedRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: { session: "ses_overhead", verdict: "completed", validations: [{ request: r1, verdict: "completed" }] },
      },
    },
    deps,
  )
  assert.match((mixedRes?.result as { content: Array<{ text: string }> }).content[0].text, /not both/)

  const emptyRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "validate_request", arguments: { session: "ses_overhead", validations: [] } },
    },
    deps,
  )
  assert.match((emptyRes?.result as { content: Array<{ text: string }> }).content[0].text, /non-empty array/)

  // Batch validate r1 and r2 in a single tool call.
  const batchRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "ses_overhead",
          validations: [
            { request: r1, verdict: "completed", "expected-result": "A passes", evidence: "test A passed" },
            { request: r2, verdict: "completed", "expected-result": "B passes", evidence: "test B passed" },
          ],
        },
      },
    },
    deps,
  )
  const batchText = (batchRes?.result as { content: Array<{ text: string }> }).content[0].text
  assert.equal((batchText.match(/rattorney\.validation/g) ?? []).length, 2)
  const batchPayload = parseAckJson(batchText) as { state: string; requests: Array<{ id: string; state: string }> }
  assert.equal(batchPayload.state, "working")
  assert.equal(batchPayload.requests.find((r) => r.id === r1)?.state, "accepted")
  assert.equal(batchPayload.requests.find((r) => r.id === r2)?.state, "accepted")
  assert.equal(batchPayload.requests.find((r) => r.id === r3)?.state, "open")

  // Single-item validate_request remains fully compatible for r3.
  const singleRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "ses_overhead",
          request: r3,
          verdict: "completed",
          "expected-result": "C passes",
          evidence: "test C passed",
        },
      },
    },
    deps,
  )
  const singlePayload = parseAckJson((singleRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
    state: string
  }
  assert.equal(singlePayload.state, "validated")

  // read_request schema tells agents to omit prompt when IDE hooks are active.
  const list = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 6, method: "tools/list" }, deps)
  const readTool = (list?.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, { description: string }> } }> }).tools.find(
    (t) => t.name === "read_request",
  )!
  assert.match(readTool.inputSchema.properties.prompt.description, /Optional when IDE hooks are active/i)
})
