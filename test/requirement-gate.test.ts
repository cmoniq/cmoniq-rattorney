import test from "node:test"
import assert from "node:assert/strict"
import { checkRequirementWriteGate, createSessionContractTool, handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, type RattorneyMcpDeps, RequestContractEngine, type RequirementContext, requirementProjectsFor, resolveTrackedTargets, WorkEngine } from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"
import { claimedTask, FakeRequirementLookup, FakeWorkEngine } from "./requirement-context-helpers.js"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { recordRequirementSearch } from "../src/adapters/requirement-turn.js"

// --- requirement-gate.test.ts (WF-RAT-05) ---
{
/**
 * TST-RAT-188: the requirement gate of a reading.
 *
 * The gate runs after the link is resolved, so a reading can pass with the fresh requirement
 * context of the task it belongs to and not only with a search of the turn. A search of another
 * session never satisfies the gate.
 */

/** The context of a task, with the hash the wording of the requirement had. */
function taskContext(textHash: string): RequirementContext {
  return {
    source: "search",
    queries: [{ query: "requirement context", matches: 3 }],
    governing: [{ id: "SRQ-RAT-187", textHash }],
    concepts: ["pr-ready"],
  }
}

test("TST-RAT-188: the gate accepts a reading with a fresh inherited context and without a search", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-fresh", claimedTask("task:t-fresh", "ses_fresh", taskContext("aaaa1111")))
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "aaaa1111")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_fresh", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_fresh",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "the reading is on record")
  assert.equal(read.record?.requests[0].reading?.requirementContext?.source, "task")
})

test("TST-RAT-188: the gate refuses a stale context and names the changed requirements", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-stale", claimedTask("task:t-stale", "ses_stale", taskContext("aaaa1111")))
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "bbbb2222")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_stale", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_stale",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, false, "the reading is not on record")
  assert.match(read.message ?? "", /SRQ-RAT-187/)
  assert.match(read.message ?? "", /reqcoon show SRQ-RAT-187/)
  assert.match(read.message ?? "", /stale/)
})

test("TST-RAT-188: the gate accepts an unchecked context while reqcoon is silent and logs it", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-silent", claimedTask("task:t-silent", "ses_silent", taskContext("aaaa1111")))
  const lookup = new FakeRequirementLookup()
  lookup.silent = true
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_silent", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_silent",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "a context that cannot be checked is accepted")
})

test("TST-RAT-188: a reading without a prior lookup is accepted (coverage is enforced at write time)", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_bare", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_bare",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "reading passes without requiring a pre-reading search")
  assert.equal(read.record?.requests[0].reading?.requirementContext, undefined)
})

test("TST-RAT-188: the search of another session never attaches to this session's reading", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_other", "requirement context", 4)
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_mine", prompt: "Do the work." })
  const read = await engine.recordReading({
    session: "ses_mine",
    requests: [{ "requested-action": "do the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true, "the reading itself is accepted")
  assert.equal(
    read.record?.requests[0].reading?.requirementContext,
    undefined,
    "the search of another session does not create a requirement context for this session",
  )
})
}

// --- requirement-gate-session.test.ts ---
{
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

function reqcoonRegistryEnv(tmp: string): NodeJS.ProcessEnv {
  const file = join(tmp, "cmoniq-tools.json")
  writeFileSync(file, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }), "utf8")
  return { ...process.env, CMONIQ_TOOLS_FILE: file }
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
  const tool = createSessionContractTool({ engine, store, defaultCwd: workspace, focusEnv: reqcoonRegistryEnv(tmp), publishContract: async () => {} })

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
}

// --- requirement-write-gate.test.ts ---
{
/**
 * TST-RAT-188: write-time requirement gate, tracked surface resolution, project scoping,
 * post-reading lookup attachment, stale-hash refresh, and already-covered re-edit exemption.
 */

function makeMonorepoWorkspace(tmp: string): string {
  const root = join(tmp, "repo")
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(root, ".reqcoon", "projects", "my-workspace.json"),
    JSON.stringify({
      system: { id: "my-workspace", prefix: "HRN", root: "../.." },
      coverage: {
        tracked_impl: ["02_configs/git/hooks"],
        ignore_impl: ["02_configs/git/hooks/test_hook.sh"],
      },
      links: [{ srq: "SRQ-HRN-016", impl: ["02_configs/git/hooks/pre-commit"] }],
    }) + "\n",
  )
  writeFileSync(
    join(root, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({
      system: { id: "rattorney", prefix: "RAT", root: "../../08_devOps_projects/rattorney" },
      coverage: { tracked_impl: ["src"] },
      links: [
        {
          srq: "SRQ-RAT-187",
          impl: ["src/core/requirement-gate.ts"],
          tests: ["test/requirement-gate.test.ts"],
          docs: ["README.md"],
        },
      ],
    }) + "\n",
  )
  writeFileSync(
    join(root, ".reqcoon", "projects", "rizzstructions.json"),
    JSON.stringify({
      system: { id: "rizzstructions", prefix: "RIZ", root: "../../08_devOps_projects/rizzstructions" },
      coverage: { tracked_impl: ["src"] },
      links: [{ srq: "SRQ-RIZ-075", impl: ["src/conditional-instructions/requirement-identification.ts"] }],
    }) + "\n",
  )
  return root
}

test("TST-RAT-188: surface resolution matches longest project root and restricts to tracked impl and .specify", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-surface-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = makeMonorepoWorkspace(tmp)

  const targets = resolveTrackedTargets(root, [
    "08_devOps_projects/rattorney/src/core/requirement-gate.ts",
    "08_devOps_projects/rattorney/test/requirement-gate.test.ts",
    "08_devOps_projects/rattorney/README.md",
    "08_devOps_projects/rattorney/.specify/system-requirements/rattorney.md",
    "02_configs/git/hooks/pre-commit",
    "02_configs/git/hooks/test_hook.sh",
    "05_documentation/02_harness/request-contract.md",
  ])

  assert.deepEqual(
    targets.map((item) => ({ project: item.projectId, rel: item.fileRelToProject, srqs: item.linkedSrqs })),
    [
      { project: "rattorney", rel: "src/core/requirement-gate.ts", srqs: ["SRQ-RAT-187"] },
      { project: "rattorney", rel: ".specify/system-requirements/rattorney.md", srqs: [] },
      { project: "my-workspace", rel: "02_configs/git/hooks/pre-commit", srqs: ["SRQ-HRN-016"] },
    ],
  )
})

test("TST-RAT-188: project-scoped lookup unlocks its project and still gates writes in another project", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-write-scope-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = makeMonorepoWorkspace(tmp)
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, requirementProjectsFor(root))
  const regFile = join(tmp, "cmoniq-tools.json")
  writeFileSync(regFile, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }), "utf8")
  const hook = createSessionContractTool({ engine, store, defaultCwd: root, focusEnv: { ...process.env, CMONIQ_TOOLS_FILE: regFile }, publishContract: async () => {} })

  await hook.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_proj",
    prompt: "Update both packages.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await engine.recordReading({
    session: "ses_proj",
    requests: [{ "requested-action": "update rattorney and rizzstructions", "expected-result": "both updated" }],
  })

  // Lookup scoped to rattorney only.
  await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_proj",
    tool: "bash",
    command: "reqcoon show SRQ-RAT-187",
  })

  const ratWrite = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_proj",
    tool: "edit_file",
    path: join(root, "08_devOps_projects/rattorney/src/core/requirement-gate.ts"),
  })
  assert.equal(ratWrite.length, 0, "rattorney write passes after SRQ-RAT-187 lookup")

  const rizWrite = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_proj",
    tool: "edit_file",
    path: join(root, "08_devOps_projects/rizzstructions/src/conditional-instructions/requirement-identification.ts"),
  })
  assert.equal(rizWrite[0]?.kind, "refuse", "rizzstructions write still refused until looked up")
  const reason = rizWrite[0]?.kind === "refuse" ? rizWrite[0].reason : ""
  assert.match(reason, /rizzstructions/)
  assert.match(reason, /SRQ-RIZ-075/)
})

test("TST-RAT-188: re-editing a previously covered file passes without continues while a new unedited file refuses", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-reedit-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = makeMonorepoWorkspace(tmp)
  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, requirementProjectsFor(root))
  const regFile = join(tmp, "cmoniq-tools.json")
  writeFileSync(regFile, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }), "utf8")
  const hook = createSessionContractTool({ engine, store, defaultCwd: root, focusEnv: { ...process.env, CMONIQ_TOOLS_FILE: regFile }, publishContract: async () => {} })

  // Turn 1: look up rattorney, edit requirement-gate.ts, record written path.
  await hook.handle({ kind: "prompt", ide: "opencode", sessionId: "ses_re", prompt: "Fix gate.", origin: "user", marks: [], ideDetails: {}, sources: {} })
  await engine.recordReading({
    session: "ses_re",
    requests: [{ "requested-action": "fix gate", "expected-result": "gate fixed" }],
  })
  await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: "ses_re", tool: "bash", command: "reqcoon search --project rattorney gate" })
  const gatePath = join(root, "08_devOps_projects/rattorney/src/core/requirement-gate.ts")
  const firstEdit = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: "ses_re", tool: "edit_file", path: gatePath })
  assert.equal(firstEdit.length, 0)
  await hook.handle({ kind: "tool.after", ide: "opencode", sessionId: "ses_re", tool: "edit_file", path: gatePath, result: "ok" })

  // Turn 2: brand-new request without continues.
  await hook.handle({ kind: "prompt", ide: "opencode", sessionId: "ses_re", prompt: "Tweak gate and charter.", origin: "user", marks: [], ideDetails: {}, sources: {} })
  await engine.recordReading({
    session: "ses_re",
    requests: [{ "requested-action": "tweak gate", "expected-result": "gate tweaked" }],
  })

  // Re-editing requirement-gate.ts passes without another lookup.
  const reEdit = await hook.handle({ kind: "tool.before", ide: "opencode", sessionId: "ses_re", tool: "edit_file", path: gatePath })
  assert.equal(reEdit.length, 0, "previously covered edited file passes on re-edit")

  // Editing an unrelated new tracked file in rattorney refuses.
  const otherEdit = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_re",
    tool: "edit_file",
    path: join(root, "08_devOps_projects/rattorney/src/charter/manager.ts"),
  })
  assert.equal(otherEdit[0]?.kind, "refuse", "unrelated new file still requires a fresh lookup")
})

test("TST-RAT-188: stale requirement hash refuses write until refreshed, and silent reqcoon fails open unchecked", async () => {
  const projects = new Map([["RAT", "rattorney"]])
  const targets = [
    {
      projectId: "rattorney",
      projectRootRel: "08_devOps_projects/rattorney",
      fileRelToProject: "src/core/requirement-gate.ts",
      repoRelativePath: "08_devOps_projects/rattorney/src/core/requirement-gate.ts",
      linkedSrqs: ["SRQ-RAT-187"],
    },
  ]
  const ctx: RequirementContext = {
    source: "task",
    governing: [{ id: "SRQ-RAT-187", textHash: "old_hash" }],
  }

  const stale = await checkRequirementWriteGate({
    targets,
    activeContexts: [ctx],
    turnSearches: [],
    coveredEditedPaths: new Set(),
    projects,
    textHashesOf: async () => new Map([["SRQ-RAT-187", "new_hash"]]),
  })
  assert.equal(stale.allowed, false)
  assert.match(stale.reason ?? "", /reqcoon show SRQ-RAT-187/)

  const unchecked = await checkRequirementWriteGate({
    targets,
    activeContexts: [ctx],
    turnSearches: [],
    coveredEditedPaths: new Set(),
    projects,
    textHashesOf: async () => undefined,
  })
  assert.equal(unchecked.allowed, true)
  assert.equal(unchecked.unchecked, true)
})

test("TST-RAT-187: post-reading reqcoon show refreshes stale governing hash on open request and claimed task", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-stale-refresh",
    claimedTask("task:t-stale-refresh", "ses_refresh", {
      source: "search",
      governing: [{ id: "SRQ-RAT-187", textHash: "old_hash" }],
    }),
  )
  const engine = new RequestContractEngine(store, work)
  await engine.recordPrompt({ session: "ses_refresh", prompt: "Fix gate." })
  await engine.recordReading({
    session: "ses_refresh",
    requests: [{ "requested-action": "fix gate", "expected-result": "gate fixed" }],
  })

  await engine.recordPostReadingLookup({
    session: "ses_refresh",
    lookup: { query: "show SRQ-RAT-187", matches: 1, projects: ["rattorney"] },
    shownIds: ["SRQ-RAT-187"],
    textHashesOf: async () => new Map([["SRQ-RAT-187", "new_hash"]]),
  })

  const task = work.tasks.get("task:t-stale-refresh")
  assert.deepEqual(task?.requirementContext?.governing, [{ id: "SRQ-RAT-187", textHash: "new_hash" }])
})

test("TST-RAT-187: showing a requirement again renews its hash in the finished requests of the session", async () => {
  const session = "ses_finished"
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "old_hash")
  lookup.hash("SRQ-RAT-188", "other_hash")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  lookup.search(session, "gate", 2)
  // A finished request holds the wording the requirements had at that time.
  await engine.recordPrompt({ session, prompt: "Fix the gate." })
  const first = await engine.recordReading({
    session,
    requests: [{
      "requested-action": "fix the gate",
      "expected-result": "the gate is fixed",
      requirements: ["SRQ-RAT-187", "SRQ-RAT-188"],
    }],
  })
  const finishedId = first.record?.requests[0].id ?? ""
  await engine.closeRequests({ requestIds: [finishedId], kind: "accepted" })
  const hashesOfFinished = async () =>
    (await engine.viewSession(session))[0].requests[0].reading?.requirementContext?.governing

  // The wording changes, and the next request of the session does not cite the requirement.
  lookup.hash("SRQ-RAT-187", "new_hash")
  await engine.recordPrompt({ session, prompt: "Tidy up." })
  await engine.recordReading({
    session,
    requests: [{ "requested-action": "tidy up", "expected-result": "it is tidy" }],
  })
  assert.deepEqual(await hashesOfFinished(), [
    { id: "SRQ-RAT-187", textHash: "old_hash" },
    { id: "SRQ-RAT-188", textHash: "other_hash" },
  ])

  await engine.recordPostReadingLookup({
    session,
    lookup: { query: "show SRQ-RAT-187", matches: 1, projects: ["rattorney"] },
    shownIds: ["SRQ-RAT-187"],
    textHashesOf: async () => new Map([["SRQ-RAT-187", "new_hash"]]),
  })

  assert.deepEqual(await hashesOfFinished(), [
    { id: "SRQ-RAT-187", textHash: "new_hash" },
    { id: "SRQ-RAT-188", textHash: "other_hash" },
  ], "only the requirement that was shown is renewed")
  const finished = (await engine.viewSession(session))[0].requests[0]
  assert.equal(finished.decision?.kind, "accepted", "the request stays finished")
  assert.ok(
    !finished.reading?.requirementContext?.queries?.some((query) => query.query === "show SRQ-RAT-187"),
    "the later lookup is not added to the finished request",
  )
})
}

// --- adapter-requirement-search.test.ts ---
{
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
  const regFile = join(tmp, "cmoniq-tools.json")
  writeFileSync(regFile, JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }), "utf8")
  const focusEnv = { ...process.env, CMONIQ_TOOLS_FILE: regFile }
  const tool = createSessionContractTool({ engine, store, defaultCwd: tmp, focusEnv, publishContract: async () => {} })
  const deps: RattorneyMcpDeps = {
    engine,
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_r",
    repoRoot: tmp,
    env: focusEnv,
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

  // the developer writes about something else: the question of the earlier request stays visible.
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
}
