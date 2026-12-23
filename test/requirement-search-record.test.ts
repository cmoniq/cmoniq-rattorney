import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClaudeCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool, MemoryStore, RequestContractEngine } from "../src/index.js"
import { requirementSearchesOfTurn } from "../src/adapters/requirement-turn.js"

/**
 * TST-RAT-187: the searches of the turn hold the query and the number of matches of each search
 * as the agent ran it - the words it searched for, and the number reqcoon answered.
 *
 * The calls are the ones Claude Code hands its hooks: the MCP answer is a list of content
 * blocks, the command line answer is the output of Bash.
 */

const SESSION = "cc-search-record"

/** The answer of the MCP search of reqcoon: seven matches, two of them returned. */
const MCP_ANSWER = JSON.stringify({ readOnly: true, project: "rattorney", query: "batch task", total: 7, returned: 2, results: [{ id: "SRQ-RAT-144" }, { id: "SRQ-RAT-157" }] })

const MCP_SHOW_ANSWER = JSON.stringify({
  readOnly: true,
  ids: ["SRQ-RAT-187", "SRQ-RAT-188"],
  requirements: [{ id: "SRQ-RAT-187" }, { id: "SRQ-RAT-188" }],
  notFound: [],
})

const SEARCHES: ReadonlyArray<{
  readonly name: string
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly response: unknown
  readonly query: string
  readonly matches: number
}> = [
  {
    name: "an MCP search keeps the total of the matches reqcoon answered",
    tool: "mcp__reqcoon__reqcoon_search",
    input: { project: "rattorney", query: "batch task", limit: 2 },
    response: [{ type: "text", text: MCP_ANSWER }],
    query: "batch task",
    matches: 7,
  },
  {
    name: "a filter-only MCP search records its filters and match total",
    tool: "mcp__reqcoon__reqcoon_search",
    input: { project: "rattorney", path: "src/core/requirement-gate.ts" },
    response: [{ type: "text", text: MCP_ANSWER }],
    query: "project=rattorney path=src/core/requirement-gate.ts",
    matches: 7,
  },
  {
    name: "an MCP show records its requirement ids and count of returned requirements",
    tool: "mcp__reqcoon__reqcoon_show",
    input: { ids: ["SRQ-RAT-187", "SRQ-RAT-188"], project: "rattorney" },
    response: [{ type: "text", text: MCP_SHOW_ANSWER }],
    query: "show SRQ-RAT-187 SRQ-RAT-188",
    matches: 2,
  },
  {
    name: "a command line search keeps its query without the redirect and the pipe",
    tool: "Bash",
    input: { command: "reqcoon search --project rattorney batch task 2>&1 | head -20" },
    response: { stdout: 'Reqcoon search (project=rattorney, query="batch task") — 7/7 match(es)', stderr: "" },
    query: "batch task",
    matches: 7,
  },
  {
    name: "a command line search keeps its query without a redirect into a file",
    tool: "Bash",
    input: { command: "reqcoon search --project rattorney batch task > /dev/null" },
    response: { stdout: "", stderr: "" },
    // The output went into the file: nothing to count, the count stays the one of the start.
    query: "batch task",
    matches: 0,
  },
  {
    name: "a filter-only command line search skips --root and records project and kind",
    tool: "Bash",
    input: { command: "reqcoon search --root /tmp/repo --project=rattorney --kind VIS --json" },
    response: { stdout: 'Reqcoon search (project=rattorney) — 3/3 match(es)', stderr: "" },
    query: "project=rattorney kind=VIS",
    matches: 3,
  },
  {
    name: "a command line show records its requirement ids and ignores show flags",
    tool: "Bash",
    input: { command: "cd /tmp/repo && reqcoon show SRQ-RAT-187 SRQ-RAT-188 --project rattorney --chain --tests --json" },
    response: { stdout: JSON.stringify({ items: [{ id: "SRQ-RAT-187" }, { id: "SRQ-RAT-188" }] }), stderr: "" },
    query: "show SRQ-RAT-187 SRQ-RAT-188",
    matches: 2,
  },
]

for (const [index, search] of SEARCHES.entries()) {
  test(`TST-RAT-187: ${search.name}`, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "rattorney-search-record-"))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const stateDir = join(tmp, "requirement-search")
    const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = stateDir
    t.after(() => {
      if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
      else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
    })

    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const hook = createSessionContractTool({ engine, store, defaultCwd: tmp, publishContract: async () => {} })
    const adapter = createClaudeCodeAdapter()
    // One session per case: the searches of a session stay in the memory of the process.
    const session = `${SESSION}-${index}`
    const call = { session_id: session, cwd: tmp, tool_name: search.tool, tool_input: search.input }

    await runHook({ adapter, tools: [hook], payload: { ...call, hook_event_name: "PreToolUse" } })
    await runHook({
      adapter,
      tools: [hook],
      payload: { ...call, hook_event_name: "PostToolUse", tool_response: search.response },
    })

    assert.deepEqual(requirementSearchesOfTurn(session, stateDir), [
      { query: search.query, matches: search.matches, projects: ["rattorney"] },
    ])
  })
}

test("TST-RAT-187: a non-reqcoon command mentioning reqcoon search is not recorded", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-search-ignore-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const stateDir = join(tmp, "requirement-search")
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = stateDir
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const hook = createSessionContractTool({ engine, store, defaultCwd: tmp, publishContract: async () => {} })
  const adapter = createClaudeCodeAdapter()
  const session = `${SESSION}-grep`

  await runHook({
    adapter,
    tools: [hook],
    payload: {
      session_id: session,
      cwd: tmp,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: 'grep -rn "reqcoon search" src/' },
    },
  })

  assert.deepEqual(requirementSearchesOfTurn(session, stateDir), [])
})
