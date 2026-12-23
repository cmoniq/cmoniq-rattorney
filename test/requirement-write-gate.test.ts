import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkRequirementWriteGate,
  createSessionContractTool,
  MemoryStore,
  RequestContractEngine,
  requirementProjectsFor,
  resolveTrackedTargets,
  type RequirementContext,
} from "../src/index.js"
import { FakeWorkEngine, claimedTask } from "./requirement-context-helpers.js"

/**
 * TST-RAT-188: write-time requirement gate, tracked surface resolution, project scoping,
 * post-reading lookup attachment, stale-hash refresh, and already-covered re-edit exemption.
 */

function makeMonorepoWorkspace(tmp: string): string {
  const root = join(tmp, "repo")
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(root, ".reqcoon", "projects", "simon-workbench.json"),
    JSON.stringify({
      system: { id: "simon-workbench", prefix: "HRN", root: "../.." },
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
      { project: "simon-workbench", rel: "02_configs/git/hooks/pre-commit", srqs: ["SRQ-HRN-016"] },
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
  const hook = createSessionContractTool({ engine, store, defaultCwd: root, publishContract: async () => {} })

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
  const hook = createSessionContractTool({ engine, store, defaultCwd: root, publishContract: async () => {} })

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
