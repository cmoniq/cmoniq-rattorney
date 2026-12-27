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
