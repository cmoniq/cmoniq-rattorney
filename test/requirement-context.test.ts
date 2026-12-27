import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { applyTaskCreateArguments, handleRattorneyMcpRequest, type JsonRpcResponse, MemoryStore, type RattorneyMcpDeps, RequestContractEngine, type RequirementContext, runCli, WorkEngine } from "../src/index.js"
import { TEST_PROJECTS } from "./projects.js"
import { claimedTask, FakeRequirementLookup, FakeWorkEngine } from "./requirement-context-helpers.js"
import { clearRequirementHashCache, readRequirementTextHashes, readRequirementTextHashesAsync } from "../src/core/requirement-hashes.js"

// --- requirement-context.test.ts ---
{
/**
 * TST-RAT-187: a request and a task carry a requirement context.
 *
 * The context says which requirements govern the work and how fresh that answer is: the
 * queries of the searches with their match counts, the governing ids with the text hash each
 * requirement had, the ontology concepts and the source the context came from.
 */

/** The ontology of a test workspace: one concept per requirement, one word to avoid. */
const ONTOLOGY = {
  concepts: [
    {
      id: "landing",
      label: "Branch landing",
      definition: "Integration of committed work from a worktree into its base branch.",
      aliases: ["land"],
      srqs: ["SRQ-RAT-153"],
    },
    {
      id: "pr-ready",
      label: "PR-ready branch",
      definition: "A branch that carries the commits of a batch task whose tests passed.",
      srqs: ["SRQ-RAT-187"],
      avoid: ["review-ready branch"],
    },
  ],
}

test("TST-RAT-187: a reading that cites requirements after a search keeps the queries, the hashes and the source", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_ctx", "requirement context", 7).hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_ctx", prompt: "Build the requirement context." })
  const read = await engine.recordReading({
    session: "ses_ctx",
    requests: [
      {
        "requested-action": "build the requirement context",
        "expected-result": "the reading carries the context",
        requirements: ["SRQ-RAT-187"],
      },
    ],
  })

  assert.equal(read.ok, true)
  const context = read.record?.requests[0].reading?.requirementContext
  assert.deepEqual(context, {
    source: "search",
    queries: [{ query: "requirement context", matches: 7 }],
    governing: [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }],
    concepts: ["pr-ready"],
  } satisfies RequirementContext)
})

test("TST-RAT-187: a reading without citations inherits the context of the linked task", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-1",
    claimedTask("task:t-1", "ses_task", {
      source: "search",
      queries: [{ query: "requirement context", matches: 3 }],
      governing: [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }],
      concepts: ["pr-ready"],
    }),
  )
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_task", prompt: "Continue the work of the task." })
  const read = await engine.recordReading({
    session: "ses_task",
    requests: [{ "requested-action": "continue the work", "expected-result": "the work is done" }],
  })

  assert.equal(read.ok, true)
  const context = read.record?.requests[0].reading?.requirementContext
  assert.equal(context?.source, "task", "the source names the task the context comes from")
  assert.deepEqual(context?.governing, [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }])
  assert.deepEqual(context?.concepts, ["pr-ready"])
})

test("TST-RAT-187: a reading that continues another request inherits its context", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_chain", "requirement context", 4).hash("SRQ-RAT-188", "320e46bb03810cd6")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_chain", prompt: "First the gate." })
  const first = await engine.recordReading({
    session: "ses_chain",
    requests: [
      {
        "requested-action": "build the gate",
        "expected-result": "the gate accepts an inherited context",
        requirements: ["SRQ-RAT-188"],
      },
    ],
  })
  assert.equal(first.ok, true)
  const firstId = first.record?.requests[0].id ?? ""

  await engine.recordPrompt({ session: "ses_chain", prompt: "Then the test." })
  const second = await engine.recordReading({
    session: "ses_chain",
    requests: [
      {
        "requested-action": "write the test",
        "expected-result": "the test proves the gate",
        continues: firstId,
      },
    ],
  })

  assert.equal(second.ok, true)
  const context = second.record?.requests[0].reading?.requirementContext
  assert.equal(context?.source, "continued", "the source names the continued request")
  assert.deepEqual(context?.governing, [{ id: "SRQ-RAT-188", textHash: "320e46bb03810cd6" }])
})

test("TST-RAT-187: the concepts of the context are the linked ones and the ones the agent names", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_concept", "requirement context", 2).hash("SRQ-RAT-153", "1111111111111111")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_concept", prompt: "Name the concepts." })
  const read = await engine.recordReading({
    session: "ses_concept",
    requests: [
      {
        "requested-action": "land the branch",
        "expected-result": "the branch is on main",
        requirements: ["SRQ-RAT-153"],
        concepts: ["landing"],
      },
    ],
  })

  assert.equal(read.ok, true)
  const context = read.record?.requests[0].reading?.requirementContext
  assert.deepEqual(context?.concepts, ["landing"])
})

test("TST-RAT-187: an unknown ontology concept is refused with the nearest concepts", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_unknown", "requirement context", 2)
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_unknown", prompt: "Name a concept." })
  const read = await engine.recordReading({
    session: "ses_unknown",
    requests: [
      {
        "requested-action": "land the branch",
        "expected-result": "the branch is on main",
        concepts: ["landing-branch"],
      },
    ],
  })

  assert.equal(read.ok, false)
  assert.match(read.message ?? "", /landing-branch/)
  assert.match(read.message ?? "", /landing/)
})

test("TST-RAT-187: a word the ontology asks to avoid is a warning, not a refusal", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_avoid", "requirement context", 2).hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_avoid", prompt: "Write the branch." })
  const read = await engine.recordReading({
    session: "ses_avoid",
    requests: [
      {
        "requested-action": "make the review-ready branch",
        "expected-result": "the branch carries the commits",
        requirements: ["SRQ-RAT-187"],
      },
    ],
  })

  assert.equal(read.ok, true, "the reading is on record")
  assert.match(read.message ?? "", /review-ready branch/)
  assert.match(read.message ?? "", /PR-ready branch/)
})

test("TST-RAT-187: a search under a claimed task replaces the context of the task and keeps the old one", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  const old: RequirementContext = {
    source: "search",
    queries: [{ query: "old context", matches: 1 }],
    governing: [{ id: "SRQ-RAT-187", textHash: "old00000000000000" }],
  }
  work.tasks.set("task:t-2", claimedTask("task:t-2", "ses_replace", old))
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_replace", "new context", 5).hash("SRQ-RAT-188", "320e46bb03810cd6")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_replace", prompt: "Read the new requirement." })
  const read = await engine.recordReading({
    session: "ses_replace",
    requests: [
      {
        "requested-action": "read the new requirement",
        "expected-result": "the task governs the new requirement",
        requirements: ["SRQ-RAT-188"],
      },
    ],
  })

  assert.equal(read.ok, true)
  const task = work.tasks.get("task:t-2")
  assert.deepEqual(
    task?.requirementContext?.governing,
    [{ id: "SRQ-RAT-188", textHash: "320e46bb03810cd6" }],
    "the context of the task is the one of the search",
  )
  assert.deepEqual(
    task?.requirementContextHistory,
    [old],
    "the context that was replaced stays in the history of the task",
  )
})

test("TST-RAT-187: a task takes the requirement ids and the text hash of every requirement", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "cb7ac7fdad83c6de")

  const created = await applyTaskCreateArguments(
    work,
    {
      title: "The requirement context",
      project: "rattorney",
      requirements: ["SRQ-RAT-187"],
    },
    { projects: TEST_PROJECTS, lookup },
  )

  assert.equal(created.ok, true)
  const task = created.ok ? created.value : undefined
  assert.ok(task, "the task was created")
  assert.deepEqual(task?.requirementContext?.governing, [
    { id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" },
  ])
  assert.deepEqual(task?.requirements, [{ project: "rattorney", srqs: ["SRQ-RAT-187"] }])
})

test("TST-RAT-187: the CLI and the MCP server take the requirement ids of a task", async () => {
  const store = new MemoryStore()
  // Stand up an isolated Reqcoon project manifest so standalone checkouts resolve SRQ-RAT-187 too.
  const workspaceDir = mkdtempSync(join(tmpdir(), "rattorney-req-ctx-"))
  mkdirSync(join(workspaceDir, ".reqcoon", "projects"), { recursive: true })
  writeFileSync(
    join(workspaceDir, ".reqcoon", "projects", "rattorney.json"),
    JSON.stringify({ system: { id: "rattorney", prefix: "RAT" } }),
    "utf8",
  )
  const registryPath = join(workspaceDir, "cmoniq-tools.json")
  writeFileSync(
    registryPath,
    JSON.stringify({ version: 1, tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } } }),
    "utf8",
  )
  const previousToolsFile = process.env.CMONIQ_TOOLS_FILE
  process.env.CMONIQ_TOOLS_FILE = registryPath
  const originalCwd = process.cwd()
  process.chdir(workspaceDir)
  try {
    const cli = await runCli(
      [
        "task",
        "create",
        "--project",
        "rattorney",
        "--title",
        "The requirement ids of the CLI",
        "--requirements",
        "SRQ-RAT-187",
      ],
      store,
    )
    assert.equal(cli, 0, "the CLI created the task")

    const deps: RattorneyMcpDeps = {
      engine: new RequestContractEngine(store),
      store,
      work: new WorkEngine(store),
      defaultSession: "ses_task_ids",
      repoRoot: workspaceDir,
      warn: () => {},
    }
    const res = (await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_task",
          arguments: {
            title: "The requirement ids of the MCP server",
            project: "rattorney",
            requirements: ["SRQ-RAT-187"],
          },
        },
      },
      deps,
    )) as JsonRpcResponse
    const result = res.result as { isError?: boolean }
    assert.equal(result.isError, undefined, "the MCP server created the task")

    const tasks = await new WorkEngine(store).listTasks({ project: "rattorney" })
    assert.equal(tasks.length, 2, "both tasks were created")
    for (const task of tasks) {
      assert.deepEqual(
        task.requirements,
        [{ project: "rattorney", srqs: ["SRQ-RAT-187"] }],
        "the task carries the requirement ids",
      )
    }
  } finally {
    process.chdir(originalCwd)
    if (previousToolsFile === undefined) delete process.env.CMONIQ_TOOLS_FILE
    else process.env.CMONIQ_TOOLS_FILE = previousToolsFile
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test("TST-RAT-187: the claimed task of a session publishes its context with its freshness", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set(
    "task:t-pub",
    claimedTask("task:t-pub", "ses_pub", {
      source: "search",
      governing: [{ id: "SRQ-RAT-187", textHash: "aaaa1111" }],
    }),
  )
  const lookup = new FakeRequirementLookup()
  lookup.hash("SRQ-RAT-187", "aaaa1111")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  const fresh = await engine.claimedRequirementContext("ses_pub")
  assert.equal(fresh?.checked, true, "reqcoon answered the hashes")
  assert.deepEqual(fresh?.changed, [], "no requirement changed")
  assert.equal(fresh?.context.source, "search")

  lookup.hash("SRQ-RAT-187", "bbbb2222")
  const stale = await engine.claimedRequirementContext("ses_pub")
  assert.deepEqual(stale?.changed, ["SRQ-RAT-187"], "the changed requirement is named")
})
}

// --- requirement-empty-context.test.ts ---
{
const ONTOLOGY = {
  concepts: [
    {
      id: "landing",
      label: "Branch landing",
      definition: "Integration of committed work from a worktree into its base branch.",
      aliases: ["land"],
      srqs: ["SRQ-RAT-153"],
    },
    {
      id: "pr-ready",
      label: "PR-ready branch",
      definition: "A branch that carries the commits of a batch task whose tests passed.",
      srqs: ["SRQ-RAT-187"],
      avoid: ["review-ready branch"],
    },
  ],
}

test("TST-RAT-187: an empty-governing search persists its context onto the request and linked task for later turns", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  work.tasks.set("task:t-none", claimedTask("task:t-none", "ses_none"))
  const lookup = new FakeRequirementLookup()
  lookup.ontology = ONTOLOGY
  lookup.search("ses_none", "typo cleanup", 0)
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_none", prompt: "Fix a typo." })
  const first = await engine.recordReading({
    session: "ses_none",
    requests: [
      {
        "requested-action": "fix the typo",
        "expected-result": "the typo is fixed",
        concepts: ["landing"],
      },
    ],
  })

  assert.equal(first.ok, true)
  const firstReq = first.record?.requests[0]
  assert.deepEqual(firstReq?.reading?.requirementContext, {
    source: "search",
    queries: [{ query: "typo cleanup", matches: 0 }],
    concepts: ["landing"],
  } satisfies RequirementContext)
  assert.deepEqual(work.tasks.get("task:t-none")?.requirementContext, {
    source: "search",
    queries: [{ query: "typo cleanup", matches: 0 }],
    concepts: ["landing"],
  } satisfies RequirementContext)

  const status = await engine.claimedRequirementContext("ses_none")
  assert.equal(status?.checked, true)
  assert.deepEqual(status?.changed, [])

  lookup.searches.delete("ses_none")
  await engine.recordPrompt({ session: "ses_none", prompt: "Also fix the second typo." })
  const second = await engine.recordReading({
    session: "ses_none",
    requests: [{ "requested-action": "fix the second typo", "expected-result": "the second typo is fixed" }],
  })
  assert.equal(second.ok, true, "the linked task passes without searching again")
  assert.equal(second.record?.requests[0].reading?.requirementContext?.source, "task")

  await engine.recordPrompt({ session: "ses_none", prompt: "Continue off-task." })
  const continued = await engine.recordReading({
    session: "ses_none",
    requests: [
      {
        "requested-action": "wrap up the typo fix",
        "expected-result": "the wrap-up is done",
        taskId: null,
        continues: firstReq?.id,
      },
    ],
  })
  assert.equal(continued.ok, true, "the continuation inherits the empty-governing context")
  assert.equal(continued.record?.requests[0].reading?.requirementContext?.source, "continued")
})

test("TST-RAT-187: a search with no citations does not wipe an existing task requirement context", async () => {
  const store = new MemoryStore()
  const work = new FakeWorkEngine()
  const existing: RequirementContext = {
    source: "search",
    queries: [{ query: "requirement context", matches: 2 }],
    governing: [{ id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" }],
    concepts: ["pr-ready"],
  }
  work.tasks.set("task:t-keep", claimedTask("task:t-keep", "ses_keep", existing))
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_keep", "side check", 0).hash("SRQ-RAT-187", "cb7ac7fdad83c6de")
  const engine = new RequestContractEngine(store, work, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_keep", prompt: "Continue the task." })
  const read = await engine.recordReading({
    session: "ses_keep",
    requests: [{ "requested-action": "continue the task", "expected-result": "the task progresses" }],
  })

  assert.equal(read.ok, true)
  assert.equal(read.record?.requests[0].reading?.requirementContext?.source, "task")
  assert.deepEqual(read.record?.requests[0].reading?.requirementContext?.governing, [
    { id: "SRQ-RAT-187", textHash: "cb7ac7fdad83c6de" },
  ])
  assert.deepEqual(work.tasks.get("task:t-keep")?.requirementContext, existing)
})

test("TST-RAT-187: continues inherits context from a completed request", async () => {
  const store = new MemoryStore()
  const lookup = new FakeRequirementLookup()
  lookup.search("ses_done", "requirement context", 3).hash("SRQ-RAT-188", "320e46bb03810cd6")
  const engine = new RequestContractEngine(store, undefined, TEST_PROJECTS, lookup)

  await engine.recordPrompt({ session: "ses_done", prompt: "First step." })
  const first = await engine.recordReading({
    session: "ses_done",
    requests: [
      {
        "requested-action": "build the gate",
        "expected-result": "the gate passes",
        requirements: ["SRQ-RAT-188"],
      },
    ],
  })
  const firstId = first.record?.requests[0].id ?? ""
  await engine.recordValidation({
    session: "ses_done",
    requestId: firstId,
    verdict: "completed",
    evidence: "all tests pass",
  })

  lookup.searches.delete("ses_done")
  await engine.recordPrompt({ session: "ses_done", prompt: "Follow-up polish." })
  const second = await engine.recordReading({
    session: "ses_done",
    requests: [
      {
        "requested-action": "polish the gate",
        "expected-result": "the polish passes",
        continues: firstId,
      },
    ],
  })
  assert.equal(second.ok, true)
  assert.equal(second.record?.requests[0].reading?.requirementContext?.source, "continued")
  assert.deepEqual(second.record?.requests[0].reading?.requirementContext?.governing, [
    { id: "SRQ-RAT-188", textHash: "320e46bb03810cd6" },
  ])
})
}

// --- requirement-hashes-fast.test.ts ---
{
function writeTempReqWorkspace(t: test.TestContext): { readonly root: string; readonly srqFile: string } {
  const root = mkdtempSync(join(tmpdir(), "rat-req-hashes-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projDir = join(root, "pkg")
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(projDir, ".specify", "system-requirements"), { recursive: true })
  const srqFile = join(projDir, ".specify", "system-requirements", "core.md")
  writeFileSync(
    srqFile,
    "| ID | Requirement | Verification | Serves | State |\n|---|---|---|---|---|\n| SRQ-FST-001 | Initial wording. | Test | UC-FST-001 | open |\n",
    "utf8",
  )
  writeFileSync(
    join(root, ".reqcoon", "projects", "fst.json"),
    JSON.stringify({
      system: { id: "fst", name: "fst", prefix: "FST", mode: "internal", root: "../../pkg" },
      links: [],
    }),
    "utf8",
  )
  return { root, srqFile }
}

test("readRequirementTextHashesAsync loads installed reqcoon in-process, caches by file stat, and invalidates on edit", async (t) => {
  clearRequirementHashCache()
  t.after(() => clearRequirementHashCache())

  const reqcoonCli = resolve(process.cwd(), "../reqcoon/dist/src/cli.js")
  if (!existsSync(reqcoonCli)) {
    t.skip("sibling reqcoon build not present")
    return
  }

  const binDir = mkdtempSync(join(tmpdir(), "rat-reqcoon-bin-"))
  t.after(() => rmSync(binDir, { recursive: true, force: true }))
  symlinkSync(reqcoonCli, join(binDir, "reqcoon"))

  const { root, srqFile } = writeTempReqWorkspace(t)
  const env = { ...process.env, PATH: binDir }

  const first = await readRequirementTextHashesAsync(root, ["SRQ-FST-001"], env)
  assert.ok(first)
  const initialHash = first.get("SRQ-FST-001")
  assert.ok(initialHash && initialHash.length > 0)

  // Warm cache hit returns the exact same hash even when PATH is emptied.
  const cached = await readRequirementTextHashesAsync(root, ["SRQ-FST-001"], { PATH: "" })
  assert.equal(cached?.get("SRQ-FST-001"), initialHash)

  // Editing the requirement file changes stat signature and immediately invalidates the cache.
  writeFileSync(
    srqFile,
    "| ID | Requirement | Verification | Serves | State |\n|---|---|---|---|---|\n| SRQ-FST-001 | Revised wording with extra obligation. | Test | UC-FST-001 | open |\n",
    "utf8",
  )
  const refreshed = await readRequirementTextHashesAsync(root, ["SRQ-FST-001"], env)
  const updatedHash = refreshed?.get("SRQ-FST-001")
  assert.ok(updatedHash && updatedHash !== initialHash, "edited requirement must produce a new textHash immediately")
})

test("CLI fallback supports --hashes-only stubs, retries legacy CLIs without --hashes-only, and fails open when missing", async (t) => {
  clearRequirementHashCache()
  t.after(() => clearRequirementHashCache())

  const stubDir = mkdtempSync(join(tmpdir(), "rat-reqcoon-stub-"))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const prevPath = process.env.PATH
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  })

  // Stub that rejects --hashes-only (legacy reqcoon behavior) and answers plain `show --json`.
  const stub = join(stubDir, "reqcoon")
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      'for arg in "$@"; do if [ "$arg" = "--hashes-only" ]; then exit 2; fi; done',
      'printf \'{"items":[{"id":"SRQ-LEG-001","textHash":"legacyhash123"}]}\n\'',
    ].join("\n"),
    "utf8",
  )
  chmodSync(stub, 0o755)
  process.env.PATH = `${stubDir}:/usr/bin:/bin`

  const syncRes = readRequirementTextHashes("/tmp", ["SRQ-LEG-001"])
  assert.equal(syncRes?.get("SRQ-LEG-001"), "legacyhash123")

  const asyncRes = await readRequirementTextHashesAsync("/tmp", ["SRQ-LEG-001"])
  assert.equal(asyncRes?.get("SRQ-LEG-001"), "legacyhash123")

  // Empty PATH fails open cleanly with undefined.
  process.env.PATH = ""
  clearRequirementHashCache()
  assert.equal(await readRequirementTextHashesAsync("/tmp", ["SRQ-LEG-001"], { PATH: "" }), undefined)
})
}
