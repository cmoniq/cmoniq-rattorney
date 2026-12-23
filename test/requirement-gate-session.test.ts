import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSessionContractTool,
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { recordRequirementSearch } from "../src/adapters/requirement-turn.js"

/**
 * TST-RAT-188: the session of the write decides which requirement lookup counts.
 *
 * The search of another session never satisfies the write-time requirement gate of this
 * session, and a reading without a session argument lands in the session that waits for it.
 */

function workspaceOf(tmp: string): string {
  const workspace = join(tmp, "workspace")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({ system: { id: "rattorney", prefix: "RAT" }, coverage: { tracked_impl: ["src"] } }) + "\n",
    "utf8",
  )
  return workspace
}

test("TST-RAT-188: a write in this session never uses the requirement lookup of another session", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-gate-other-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const workspace = workspaceOf(tmp)
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const tool = createSessionContractTool({ engine, store, defaultCwd: workspace, publishContract: async () => {} })

  recordRequirementSearch("ses_other", { query: "requirement context", matches: 4, projects: ["rattorney"] })
  await engine.recordPrompt({ session: "ses_other", prompt: "The other work.", repo: workspace })
  await engine.recordReading({
    session: "ses_other",
    requests: [{ "requested-action": "the other work", "expected-result": "it is done" }],
  })

  await engine.recordPrompt({ session: "ses_mine", prompt: "My work.", repo: workspace })
  await engine.recordReading({
    session: "ses_mine",
    requests: [{ "requested-action": "my work", "expected-result": "it is done" }],
  })

  const refused = await tool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_mine",
    tool: "edit_file",
    path: join(workspace, "src/core/engine.ts"),
  })
  assert.equal(refused[0]?.kind, "refuse", "the other session's search does not unlock this session's write")
  assert.match(refused[0]?.kind === "refuse" ? refused[0].reason : "", /rattorney/)
})

test("TST-RAT-188: a reading without a session argument finds the session that waits for a reading", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-gate-mine-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const workspace = workspaceOf(tmp)
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_other",
    repoRoot: workspace,
    warn: () => {},
  }

  await engine.recordPrompt({ session: "ses_other", prompt: "The other work.", repo: workspace })
  await engine.recordReading({
    session: "ses_other",
    requests: [{ "requested-action": "the other work", "expected-result": "it is done" }],
  })

  recordRequirementSearch("ses_mine", { query: "requirement context", matches: 4, projects: ["rattorney"] })
  await engine.recordPrompt({ session: "ses_mine", prompt: "My work.", repo: workspace })

  const res = (await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          prompt: "My work.",
          requests: [
            { title: "My work", "requested-action": "my work", "expected-result": "it is done" },
          ],
        },
      },
    },
    deps,
  )) as JsonRpcResponse
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const text = result.content?.[0]?.text ?? ""

  assert.match(text, /reading is on record/)
  const records = await store.listAllMessages()
  const mine = records.find((record) => record.session === "ses_mine")
  assert.equal(mine?.requests.length, 1, "the reading landed in the session that waits for it")
})
