import { BODY, captureCli, sha256 } from "./memory-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConflictError, CouchDBStore, handleRattorneyMcpRequest, importMemoryCorpus, type JsonRpcResponse, makeMemoryId, memoryDateFromId, MemoryEngine, MemoryStore, parseMemoryMetadata, type RattorneyMcpDeps, RequestContractEngine, WorkEngine } from "../src/index.js"
import { startCouchdbFixture } from "./couchdb-fixture.js"

// --- memory.test.ts ---
{
test("a memory keeps its Markdown verbatim and is found by its id", async () => {
  const store = new MemoryStore()
  const engine = new MemoryEngine(store)

  const memory = await engine.add({ body: BODY })

  assert.equal(memory.id, "mem_2026-11-28_the-rule-that-was-learned")
  assert.equal(memory.title, "The rule that was learned")
  assert.equal(memory.date, "2026-11-28")
  assert.deepEqual(memory.tags, ["rule", "harness"])
  assert.equal(memory.schemaVersion, 1)
  assert.equal(memory.type, "memory")

  // The body is the file, byte for byte: the front matter included.
  const stored = await store.getMemory(memory.id)
  assert.equal(stored?.value.body, BODY)
  assert.equal(sha256(stored!.value.body), sha256(BODY))
  assert.equal(typeof stored?.rev, "string")
})

test("a memory is created once - a second write is refused, the old bytes stay", async () => {
  const store = new MemoryStore()
  const engine = new MemoryEngine(store)

  const memory = await engine.add({ body: BODY })
  await assert.rejects(
    () => engine.add({ body: "a different body under the same id", id: memory.id }),
    (err: unknown) => err instanceof ConflictError,
  )

  const stored = await store.getMemory(memory.id)
  assert.equal(stored?.value.body, BODY)
  assert.equal((await store.listMemories()).length, 1)
})

test("a wrong memory is superseded by a new one that names it", async () => {
  const store = new MemoryStore()
  const engine = new MemoryEngine(store)

  const old = await engine.add({ body: "# The old rule\n\nDo it this way." })
  const fresh = await engine.add({
    body: "# The new rule\n\nDo it that way.",
    supersedes: [old.id],
  })

  assert.deepEqual(fresh.supersedes, [old.id])
  const superseding = await store.listMemories({ supersedes: old.id })
  assert.equal(superseding.length, 1)
  assert.equal(superseding[0].value.id, fresh.id)
  // The old memory keeps its bytes: it is a state from the past.
  assert.equal((await store.getMemory(old.id))?.value.body, "# The old rule\n\nDo it this way.")
})

test("the metadata is derived from the Markdown when it is not given", () => {
  const withoutFrontMatter = parseMemoryMetadata(
    "# A heading is the title\n\n**Tags:** `one, two`\n\n**Created:** 2026-04-20\n",
    "mem_2026-04-20_a-heading-is-the-title",
  )
  assert.equal(withoutFrontMatter.title, "A heading is the title")
  assert.equal(withoutFrontMatter.date, "2026-04-20")
  assert.deepEqual(withoutFrontMatter.tags, ["one", "two"])

  // The front matter wins over the heading.
  const withFrontMatter = parseMemoryMetadata(
    "---\ntitle: From the front matter\ntags: [x]\n---\n\n# From the heading\n",
    "mem_2026-11-28_x",
  )
  assert.equal(withFrontMatter.title, "From the front matter")
  assert.deepEqual(withFrontMatter.tags, ["x"])

  // The date of the id is the last resort.
  assert.equal(memoryDateFromId("mem_2026-11-28_x"), "2026-11-28")
  assert.equal(memoryDateFromId("mem_20261128_x"), "2026-11-28")
  assert.equal(memoryDateFromId("mem_2026-11-28_x"), "2026-11-28")
  assert.equal(makeMemoryId("A Title", "2026-11-28"), "mem_2026-11-28_a-title")
})

test("the filters and the search narrow the corpus", async () => {
  const store = new MemoryStore()
  const engine = new MemoryEngine(store)

  await engine.add({ body: "# The CouchDB is shared\n\n**Tags:** `store`\n", date: "2026-11-20" })
  await engine.add({ body: "# The index was behind\n\n**Tags:** `memory, index`\n", date: "2026-11-28" })

  const byTag = await engine.list({ tags: ["memory"] })
  assert.equal(byTag.length, 1)
  assert.equal(byTag[0].value.title, "The index was behind")

  const byDate = await engine.list({ since: "2026-11-21" })
  assert.equal(byDate.length, 1)
  assert.equal(byDate[0].value.date, "2026-11-28")

  const found = await engine.search({ query: "couchdb" })
  assert.equal(found.length, 1)
  assert.equal(found[0].value.title, "The CouchDB is shared")
})

test("the CouchDB store holds a memory the same way, and every store reaches it", async (t) => {
  const fixture = await startCouchdbFixture()
  if (!fixture) {
    t.skip("docker is not available - the test brings its own CouchDB")
    return
  }
  const suffix = randomBytes(4).toString("hex")
  const storeA = new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb: `rattorney_test_req_${suffix}`,
    approvalsDb: `rattorney_test_app_${suffix}`,
    tasksDb: `rattorney_test_tasks_${suffix}`,
    incidentsDb: `rattorney_test_incidents_${suffix}`,
    memoriesDb: `rattorney_test_mem_${suffix}`,
    timeoutMs: 5000,
  })
  const storeB = new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb: `rattorney_test_req_${suffix}`,
    approvalsDb: `rattorney_test_app_${suffix}`,
    tasksDb: `rattorney_test_tasks_${suffix}`,
    incidentsDb: `rattorney_test_incidents_${suffix}`,
    memoriesDb: `rattorney_test_mem_${suffix}`,
    timeoutMs: 5000,
  })
  t.after(async () => {
    await storeA.destroyDatabases()
    fixture.stop()
  })

  await storeA.init()
  const engine = new MemoryEngine(storeA)

  const memory = await engine.add({ body: BODY })
  assert.equal(memory.id, "mem_2026-11-28_the-rule-that-was-learned")

  // Another store - another worktree - reads the same memory, byte for byte.
  const read = await storeB.getMemory(memory.id)
  assert.equal(read?.value.body, BODY)
  assert.equal(sha256(read!.value.body), sha256(BODY))
  assert.equal(read?.value.title, "The rule that was learned")
  assert.deepEqual(read?.value.tags, ["rule", "harness"])

  // The create-only rule holds on CouchDB as well.
  await assert.rejects(
    () => storeB.putMemory({ ...memory, body: "another body" }),
    (err: unknown) => err instanceof ConflictError,
  )

  // The filters work on CouchDB too.
  const byTag = await storeB.listMemories({ tags: ["harness"] })
  assert.equal(byTag.length, 1)
  const byDate = await storeB.listMemories({ since: "2026-11-29" })
  assert.equal(byDate.length, 0)
})

test("the import keeps every body verbatim and is idempotent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-memories-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const first = "# The first memory\n\n**Tags:** `one`\n\n**Created:** 2026-11-20\n\nThe body of the first.\n"
  const second = "---\ntitle: The second memory\ndate: 2026-11-21\ntags: [two]\n---\n\nThe body of the second.\n"
  writeFileSync(join(dir, "mem_2026-11-20_the-first-memory.md"), first, "utf8")
  writeFileSync(join(dir, "mem_2026-11-21_the-second-memory.md"), second, "utf8")
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({
      memories: [
        { id: "mem_2026-11-20_the-first-memory", title: "The indexed title", tags: ["one"], created: "20261120" },
      ],
    }),
    "utf8",
  )
  // The README of a folder describes the folder - it is not a memory.
  writeFileSync(join(dir, "README.md"), "# The memories\n", "utf8")

  const store = new MemoryStore()
  const engine = new MemoryEngine(store)

  const result = await importMemoryCorpus(engine, { dir, indexPath: join(dir, "index.json") })
  assert.equal(result.failed.length, 0)
  assert.equal(result.found, 2)
  assert.equal(result.imported.length, 2)
  assert.equal((await store.listMemories()).length, 2)

  // The body of every file is the body of its memory, byte for byte.
  const imported = await store.getMemory("mem_2026-11-20_the-first-memory")
  assert.equal(imported?.value.body, first)
  assert.equal(sha256(imported!.value.body), sha256(first))
  const importedSecond = await store.getMemory("mem_2026-11-21_the-second-memory")
  assert.equal(importedSecond?.value.body, second)
  assert.equal(sha256(importedSecond!.value.body), sha256(second))

  // The metadata comes from the strongest source that has it.
  assert.equal(imported?.value.title, "The indexed title")
  assert.deepEqual(imported?.value.tags, ["one"])
  assert.equal(imported?.value.date, "2026-11-20")
  assert.equal(importedSecond?.value.title, "The second memory")
  assert.deepEqual(importedSecond?.value.tags, ["two"])

  // A second import writes nothing: the memories are there already.
  const again = await importMemoryCorpus(engine, { dir, indexPath: join(dir, "index.json") })
  assert.equal(again.imported.length, 0)
  assert.equal(again.skipped.length, 2)
  assert.equal(again.failed.length, 0)
  assert.equal((await store.listMemories()).length, 2)
})

test("the import reads an index entry whose day is a number", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-memories-numeric-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const body = "# The numbered memory\n\nThe body.\n"
  writeFileSync(join(dir, "mem_20261127_the-numbered-memory.md"), body, "utf8")
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({
      memories: [
        {
          id: "mem_20261127_the-numbered-memory",
          title: "The numbered memory",
          tags: ["number"],
          created: 20261127,
        },
      ],
    }),
    "utf8",
  )

  const store = new MemoryStore()
  const result = await importMemoryCorpus(new MemoryEngine(store), {
    dir,
    indexPath: join(dir, "index.json"),
  })

  // The corpus wrote the day as a number in some entries - an import that fails on that
  // leaves a hole in the corpus, and a hole is invisible until someone looks for it.
  assert.equal(result.failed.length, 0)
  assert.equal(result.imported.length, 1)
  const memory = await store.getMemory("mem_20261127_the-numbered-memory")
  assert.equal(memory?.value.date, "2026-11-27")
  assert.equal(memory?.value.body, body)
})

test("the memory CLI adds, lists, shows and searches a memory", async () => {
  const store = new MemoryStore()

  const added = await captureCli(
    ["memory", "add", "--title", "The rule that was learned", "--body", BODY, "--tags", "rule,harness"],
    store,
  )
  assert.match(added, /mem_2026-11-28_the-rule-that-was-learned/)

  const listed = await captureCli(["memory", "list"], store)
  assert.match(listed, /1 memories/)
  assert.match(listed, /The rule that was learned/)

  const shown = await captureCli(["memory", "show", "mem_2026-11-28_the-rule-that-was-learned"], store)
  assert.equal(shown, BODY)

  const searched = await captureCli(["memory", "search", "harness"], store)
  assert.match(searched, /1 memories match/)
})

test("the memory CLI exports the store as a folder of Markdown", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-memory-export-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, "memories")

  const store = new MemoryStore()
  await captureCli(
    ["memory", "add", "--title", "The exported memory", "--body", BODY, "--tags", "export"],
    store,
  )

  const exported = await captureCli(["memory", "export", "--out", out], store)
  assert.match(exported, /Exported 1 memories/)

  // The body of the exported file is the body of the memory, byte for byte.
  const file = join(out, "mem_2026-11-28_the-exported-memory.md")
  assert.equal(readFileSync(file, "utf8"), BODY)
  assert.equal(sha256(readFileSync(file)), sha256(BODY))

  // The catalog names every memory with its title, its tags and its day.
  const catalog = JSON.parse(readFileSync(join(out, "index.json"), "utf8"))
  assert.equal(catalog.memories.length, 1)
  assert.equal(catalog.memories[0].id, "mem_2026-11-28_the-exported-memory")
  assert.equal(catalog.memories[0].title, "The exported memory")
  assert.deepEqual(catalog.memories[0].tags, ["export"])
  assert.equal(catalog.memories[0].created, "2026-11-28")
})

test("the MCP tools write, list, read and search a memory", async () => {
  const store = new MemoryStore()
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mem",
    warn: () => {},
  }

  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const res = (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )) as JsonRpcResponse
    const result = res.result as { content?: Array<{ type: string; text?: string }> }
    return JSON.parse(result.content?.[0]?.text ?? "null")
  }

  const created = (await call("add_memory", { body: BODY })) as { id: string; title: string }
  assert.equal(created.id, "mem_2026-11-28_the-rule-that-was-learned")
  assert.equal(created.title, "The rule that was learned")

  const listed = (await call("list_memories", {})) as Array<{ id: string; excerpt: string }>
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, created.id)
  // The listing carries the summary, not the body.
  assert.ok(!JSON.stringify(listed).includes("## The rule"))

  const read = (await call("get_memory", { id: created.id })) as { body: string }
  assert.equal(read.body, BODY)

  const found = (await call("search_memories", { query: "harness" })) as Array<{ id: string }>
  assert.equal(found.length, 1)
})
}

// --- memory-adapter.test.ts ---
{
test("a refused memory write is an error, not a warning that reads like a result", async () => {
  // The MCP server: the refusal is a JSON-RPC error.
  const store = new MemoryStore()
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mem",
    warn: () => {},
  }
  const call = async (args: Record<string, unknown>): Promise<JsonRpcResponse> =>
    (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_memory", arguments: args } },
      deps,
    )) as JsonRpcResponse

  const first = await call({ body: BODY })
  assert.ok(first.result)

  const second = await call({ body: BODY })
  assert.equal(second.result, undefined)
  assert.match(second.error?.message ?? "", /already exists/)
  assert.equal(second.error?.code, -32001)
})
}
