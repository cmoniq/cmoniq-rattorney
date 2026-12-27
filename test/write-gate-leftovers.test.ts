import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildWriteStaleRefusal,
  checkRequirementWriteGate,
  createSessionContractTool,
  extractWrittenPaths,
  MemoryStore,
  RequestContractEngine,
  requirementProjectsFor,
  resolveTrackedTargets,
  type RequirementContext,
} from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"
import { claimedTask, FakeRequirementLookup, FakeWorkEngine } from "./requirement-context-helpers.js"

/**
 * TST-RAT-002, TST-RAT-188: write-gate leftovers — plain `git restore` exemption and explicit
 * missing-textHash refusal messaging.
 */
const CWD = "/home/dev/work"

function written(command: string): string[] {
  return extractWrittenPaths("shell", { command }, CWD)
}

test("TST-RAT-002: plain git restore (undo to index/HEAD) is exempt from extractWrittenPaths while non-HEAD --source stays tracked", () => {
  assert.deepEqual(written("git restore -- src/a.ts"), [])
  assert.deepEqual(written("git restore src/a.ts"), [])
  assert.deepEqual(written("git restore --staged -- src/a.ts"), [])
  assert.deepEqual(written("git restore -S -W -- src/a.ts"), [])
  assert.deepEqual(written("git restore --source=HEAD -- src/a.ts"), [])
  assert.deepEqual(written("git restore -s HEAD -- src/a.ts"), [])

  assert.deepEqual(written("git restore --source=origin/main -- src/a.ts"), ["/home/dev/work/src/a.ts"])
  assert.deepEqual(written("git restore -s other-branch -- src/a.ts"), ["/home/dev/work/src/a.ts"])
  assert.deepEqual(written("git restore -s other-branch src/a.ts"), ["/home/dev/work/src/a.ts"])
  assert.deepEqual(written("git checkout -- src/a.ts"), ["/home/dev/work/src/a.ts"])
  assert.deepEqual(written("git restore -- src/a.ts && echo x > src/b.ts"), ["/home/dev/work/src/b.ts"])
})

test("TST-RAT-188: plain git restore passes the requirement write gate while git restore --source and edits stay gated", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-restore-gate-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, "repo")
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(root, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({
      system: { id: "rattorney", prefix: "RAT", root: "../../08_devOps_projects/rattorney" },
      coverage: { tracked_impl: ["src"] },
      links: [{ srq: "SRQ-RAT-188", impl: ["src/core/requirement-write-gate.ts"] }],
    }) + "\n",
  )

  const previous = process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
  process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = join(tmp, "requirement-search")
  t.after(() => {
    if (previous === undefined) delete process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR
    else process.env.RATTORNEY_REQUIREMENT_SEARCH_DIR = previous
  })

  const regFile = join(tmp, "cmoniq-tools.json")
  writeFileSync(
    regFile,
    JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }),
    "utf8",
  )
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, undefined, requirementProjectsFor(root))
  const hook = createSessionContractTool({
    engine,
    store,
    defaultCwd: root,
    focusEnv: { ...process.env, CMONIQ_TOOLS_FILE: regFile },
    publishContract: async () => {},
  })

  await hook.handle({
    kind: "prompt",
    ide: "opencode",
    sessionId: "ses_restore",
    prompt: "Revert half-edited file.",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  await engine.recordReading({
    session: "ses_restore",
    requests: [{ "requested-action": "revert file", "expected-result": "file reverted" }],
  })

  const tracked = "08_devOps_projects/rattorney/src/core/requirement-write-gate.ts"

  const plainRestore = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_restore",
    tool: "bash",
    command: `git restore -- ${tracked}`,
  })
  assert.equal(plainRestore.length, 0, "plain git restore passes the requirement write gate without a lookup")

  const crossBranchRestore = await hook.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "ses_restore",
    tool: "bash",
    command: `git restore --source=origin/main -- ${tracked}`,
  })
  assert.equal(crossBranchRestore[0]?.kind, "refuse", "git restore --source=<other> remains gated")
  assert.match(crossBranchRestore[0]?.kind === "refuse" ? crossBranchRestore[0].reason : "", /SRQ-RAT-188/)
})

test("TST-RAT-188: missing textHash in write-gate refusal states no hash was recorded instead of claiming it changed", async () => {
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
  const missingCtx: RequirementContext = {
    source: "task",
    governing: [{ id: "SRQ-RAT-187" }],
  }

  const missingVerdict = await checkRequirementWriteGate({
    targets,
    activeContexts: [missingCtx],
    turnSearches: [],
    coveredEditedPaths: new Set(),
    projects,
    textHashesOf: async () => new Map([["SRQ-RAT-187", "current_hash"]]),
  })
  assert.equal(missingVerdict.allowed, false)
  assert.match(missingVerdict.reason ?? "", /no recorded text hash/i)
  assert.match(missingVerdict.reason ?? "", /no text hash recorded/i)
  assert.doesNotMatch(missingVerdict.reason ?? "", /\bchanged\b/i)
  assert.match(missingVerdict.reason ?? "", /reqcoon show SRQ-RAT-187/)

  const mixed = buildWriteStaleRefusal([
    { id: "SRQ-RAT-187", textHash: "old_hash" },
    { id: "SRQ-RAT-188" },
  ])
  assert.match(mixed, /SRQ-RAT-187.*changed.*old_hash/i)
  assert.match(mixed, /SRQ-RAT-188.*no text hash recorded/i)
})

test("TST-RAT-188: missing textHash in reading-time stale refusal states no hash was recorded instead of claiming it changed", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-missing-hash",
    claimedTask("task:t-missing-hash", "ses_missing_hash", {
      source: "search",
      governing: [{ id: "SRQ-RAT-187" }],
    }),
  )
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "current_hash")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_missing_hash", prompt: "Continue task." })
  const read = await engine.recordReading({
    session: "ses_missing_hash",
    requests: [{ "requested-action": "continue task", "expected-result": "task done" }],
  })

  assert.equal(read.ok, false)
  assert.match(read.message ?? "", /stale/i)
  assert.match(read.message ?? "", /no recorded text hash/i)
  assert.match(read.message ?? "", /no text hash recorded/i)
  assert.doesNotMatch(read.message ?? "", /\bchanged\b/i)
  assert.match(read.message ?? "", /reqcoon show SRQ-RAT-187/)
})

test("TST-RAT-188: the gate refuses a stale inherited task context even when searches ran in the same turn", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-stale-search",
    claimedTask("task:t-stale-search", "ses_stale_search", {
      source: "search",
      queries: [{ query: "requirement context", matches: 3 }],
      governing: [{ id: "SRQ-RAT-187", textHash: "aaaa1111" }],
      concepts: ["pr-ready"],
    }),
  )
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_stale_search", "unrelated query", 2)
  lookup.hash("SRQ-RAT-187", "bbbb2222")
  lookup.hash("SRQ-RAT-188", "cccc3333")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_stale_search", prompt: "Continue the task and handle a fresh item." })
  const read = await engine.recordReading({
    session: "ses_stale_search",
    requests: [
      {
        "requested-action": "handle a fresh item",
        "expected-result": "the fresh item is done",
        taskId: null,
        requirements: ["SRQ-RAT-188"],
      },
      {
        "requested-action": "continue the task",
        "expected-result": "the task is done",
      },
    ],
  })

  assert.equal(read.ok, false, "a stale inherited task context is refused even when searches ran")
  assert.match(read.message ?? "", /Request #2/)
  assert.match(read.message ?? "", /SRQ-RAT-187/)
  assert.match(read.message ?? "", /reqcoon show SRQ-RAT-187/)
  assert.match(read.message ?? "", /stale/)
})

test("TST-RAT-188: the gate refuses a stale inherited continued context even when searches ran in the same turn", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_stale_cont", "requirement context", 3)
  lookup.hash("SRQ-RAT-187", "aaaa1111")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_stale_cont", prompt: "Start the work." })
  const first = await engine.recordReading({
    session: "ses_stale_cont",
    requests: [
      {
        "requested-action": "start the work",
        "expected-result": "the work is started",
        requirements: ["SRQ-RAT-187"],
      },
    ],
  })
  assert.equal(first.ok, true)
  const firstId = first.record?.requests[0].id ?? ""

  // Requirement wording changes and a new search runs in the next turn, but the continued
  // request does not re-cite the changed requirement.
  lookup.hash("SRQ-RAT-187", "bbbb2222")
  lookup.search("ses_stale_cont", "unrelated lookup", 1)

  await engine.recordPrompt({ session: "ses_stale_cont", prompt: "Continue the work." })
  const second = await engine.recordReading({
    session: "ses_stale_cont",
    requests: [
      {
        "requested-action": "continue the work",
        "expected-result": "the work is finished",
        continues: firstId,
      },
    ],
  })

  assert.equal(second.ok, false, "a stale inherited continued context is refused even when searches ran")
  assert.match(second.message ?? "", /SRQ-RAT-187/)
  assert.match(second.message ?? "", /reqcoon show SRQ-RAT-187/)
  assert.match(second.message ?? "", /stale/)

  // Re-citing the requirement after a search creates a fresh "search" context and passes.
  const refreshed = await engine.recordReading({
    session: "ses_stale_cont",
    requests: [
      {
        "requested-action": "continue the work",
        "expected-result": "the work is finished",
        continues: firstId,
        requirements: ["SRQ-RAT-187"],
      },
    ],
  })
  assert.equal(refreshed.ok, true, "re-citing with a search in the same turn refreshes the context")
  assert.equal(refreshed.record?.requests[0].reading?.requirementContext?.source, "search")
  assert.deepEqual(refreshed.record?.requests[0].reading?.requirementContext?.governing, [
    { id: "SRQ-RAT-187", textHash: "bbbb2222" },
  ])
})

test("TST-RAT-188: linkedEvidence and test/Markdown evidence files beneath tracked_impl stay ungated", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-surface-evidence-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, "repo")
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(root, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({
      system: { id: "rattorney", prefix: "RAT", root: "../.." },
      coverage: { tracked_impl: ["src"] },
      links: [
        {
          srq: "SRQ-RAT-188",
          impl: ["src/core/requirement-gate.ts", "src/core/prompt-template.md"],
          tests: ["src/fixtures/gate-helper.ts"],
          docs: ["src/notes/architecture.txt"],
        },
      ],
    }) + "\n",
  )

  const targets = resolveTrackedTargets(root, [
    "src/core/requirement-gate.ts",
    "src/core/other.ts",
    "src/core/prompt-template.md",
    ".specify/system-requirements/rattorney.md",
    "src/fixtures/gate-helper.ts",
    "src/notes/architecture.txt",
    "src/core/requirement-gate.test.ts",
    "src/core/requirement-gate.spec.ts",
    "src/core/test_gate.py",
    "src/README.md",
    "src/guide.mdx",
    "src/__tests__/helper.ts",
    "src/docs/notes.txt",
    "scripts/outside.ts",
  ])

  assert.deepEqual(
    targets.map((item) => ({ project: item.projectId, rel: item.fileRelToProject, srqs: item.linkedSrqs })),
    [
      { project: "rattorney", rel: "src/core/requirement-gate.ts", srqs: ["SRQ-RAT-188"] },
      { project: "rattorney", rel: "src/core/other.ts", srqs: [] },
      { project: "rattorney", rel: "src/core/prompt-template.md", srqs: ["SRQ-RAT-188"] },
      { project: "rattorney", rel: ".specify/system-requirements/rattorney.md", srqs: [] },
    ],
  )
})
