import { BODY, captureCli, sha256 } from "./memory-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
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

test("CouchDBStore.putMemory returns the revision from a CouchDB { ok, id, rev } PUT response", async (t) => {
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not_found", reason: "missing" }))
      return
    }
    if (req.method === "PUT") {
      res.writeHead(201, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, id: "mem_2026-12-27_rev-check", rev: "1-abc123def456" }))
      return
    }
    res.writeHead(405)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const port = (server.address() as AddressInfo).port
  const store = new CouchDBStore({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 })
  const stored = await store.putMemory({
    id: "mem_2026-12-27_rev-check",
    schemaVersion: 1,
    type: "memory",
    kind: "decision",
    title: "Rev check",
    date: "2026-12-27",
    tags: ["store"],
    supersedes: [],
    body: "# Rev check\n",
    createdAt: "2026-12-27T00:00:00.000Z",
  })
  assert.equal(stored.rev, "1-abc123def456")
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
    workersDb: `rattorney_test_workers_${suffix}`,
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
    workersDb: `rattorney_test_workers_${suffix}`,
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

test("memory search ranks whole-phrase first, then distinct query words (3+ letters or digit, case-insensitive), newest first", async () => {
  const store = new MemoryStore()
  let tick = 0
  const clock = (): Date => new Date(Date.UTC(2026, 11, 25, 10, 0, tick++))
  const engine = new MemoryEngine(store, clock)

  // Multi-word query where no memory holds the exact phrase:
  // "rattorney land benchhound tests remote host load"
  await engine.add({
    title: "Only one word",
    date: "2026-12-25",
    tags: ["rattorney"],
    body: "# Only one word\n\nMentions rattorney rattorney rattorney repeatedly.\n",
  })
  await engine.add({
    title: "Three matching words older",
    date: "2026-12-20",
    tags: ["benchhound"],
    body: "# Three matching words older\n\nLanding tests.\n",
  })
  await engine.add({
    title: "Three matching words newer",
    date: "2026-12-24",
    tags: ["benchhound"],
    body: "# Three matching words newer\n\nLANDING on the remote machine.\n",
  })
  await engine.add({
    title: "Five matching words",
    date: "2026-12-18",
    tags: ["rattorney", "benchhound"],
    body: "# Five matching words\n\nRemote host load.\n",
  })
  await engine.add({
    title: "No match at all",
    date: "2026-12-26",
    tags: ["unrelated"],
    body: "# No match at all\n\nThis note talks only about coffee to go in a cup.\n",
  })

  const ranked = await engine.search({ query: "rattorney land benchhound tests remote host load" })
  assert.deepEqual(
    ranked.map((doc) => doc.value.title),
    [
      "Five matching words",
      "Three matching words newer",
      "Three matching words older",
      "Only one word",
    ],
  )

  // Whole-phrase match always precedes every other memory, newest phrase match first.
  const phraseStore = new MemoryStore()
  let phraseTick = 0
  const phraseEngine = new MemoryEngine(phraseStore, () => new Date(Date.UTC(2026, 11, 25, 12, 0, phraseTick++)))
  await phraseEngine.add({
    title: "Separate words newer",
    date: "2026-12-26",
    body: "# Separate words newer\n\nUses v2 and alpha and beta separately.\n",
  })
  await phraseEngine.add({
    title: "Exact phrase older",
    date: "2026-12-20",
    body: "# Exact phrase older\n\nExact match for alpha v2 here.\n",
  })
  await phraseEngine.add({
    title: "Exact phrase newer",
    date: "2026-12-25",
    body: "# Exact phrase newer\n\nAlso has ALPHA V2 in upper case.\n",
  })
  await phraseEngine.add({
    title: "Only short word to",
    date: "2026-12-26",
    body: "# Only short word to\n\nWords like to and in do not count.\n",
  })

  const phraseRanked = await phraseEngine.search({ query: "alpha v2 to" })
  // Whole phrase "alpha v2 to" matches none; "alpha" (5 letters) and "v2" (digit) match 3 memories, "to" ignored.
  assert.deepEqual(
    phraseRanked.map((doc) => doc.value.title),
    ["Separate words newer", "Exact phrase newer", "Exact phrase older"],
  )

  const exactPhrase = await phraseEngine.search({ query: "alpha v2" })
  assert.deepEqual(
    exactPhrase.map((doc) => doc.value.title),
    ["Exact phrase newer", "Exact phrase older", "Separate words newer"],
  )
})

test("memory search without limit keeps all phrase matches and at most 20 others, reporting omitted count in CLI and MCP", async () => {
  const store = new MemoryStore()
  let tick = 0
  const engine = new MemoryEngine(store, () => new Date(Date.UTC(2026, 11, 25, 14, 0, tick++)))

  // Add 3 phrase matches and 25 word-only matches (28 total).
  for (let i = 1; i <= 3; i++) {
    await engine.add({
      id: `mem_2026-12-25_phrase-${String(i).padStart(2, "0")}`,
      title: `Phrase match ${i}`,
      date: "2026-12-25",
      body: `# Phrase match ${i}\n\nContains rattorney landing exact phrase.\n`,
    })
  }
  for (let i = 1; i <= 25; i++) {
    await engine.add({
      id: `mem_2026-12-25_word-${String(i).padStart(2, "0")}`,
      title: `Word match ${i}`,
      date: "2026-12-25",
      body: `# Word match ${i}\n\nMentions rattorney only.\n`,
    })
  }

  // CLI text output: 3 phrase + 20 word-only = 23 shown, 5 left out.
  const cliText = await captureCli(["memory", "search", "rattorney landing"], store)
  assert.match(cliText, /28 memories match/)
  assert.match(cliText, /5 left out/)
  const cliLines = cliText.trim().split("\n").slice(1)
  assert.equal(cliLines.length, 23)
  assert.match(cliLines[0], /Phrase match 3/)
  assert.match(cliLines[2], /Phrase match 1/)
  assert.match(cliLines[3], /Word match 25/)

  // CLI --as-json and MCP search_memories return the exact same ordered summaries and omitted count.
  const cliJsonText = await captureCli(["memory", "search", "rattorney landing", "--as-json"], store)
  const cliJson = JSON.parse(cliJsonText) as Array<{ id: string }>

  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mem_parity",
    warn: () => {},
  }
  const mcpRes = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_memories", arguments: { query: "rattorney landing" } } },
    deps,
  )) as JsonRpcResponse
  const mcpBlocks = (mcpRes.result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  const mcpJson = JSON.parse(mcpBlocks[0]?.text ?? "null") as Array<{ id: string }>
  assert.deepEqual(mcpJson, cliJson)
  assert.equal(mcpJson.length, 23)
  assert.match(mcpBlocks[1]?.text ?? "", /5.*left out/i)

  // Explicit limit cuts the ordered list identically in CLI and MCP.
  const cliLimitedText = await captureCli(["memory", "search", "rattorney landing", "--limit", "5", "--as-json"], store)
  const cliLimited = JSON.parse(cliLimitedText) as Array<{ id: string }>
  const mcpLimitedRes = (await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_memories", arguments: { query: "rattorney landing", limit: 5 } } },
    deps,
  )) as JsonRpcResponse
  const mcpLimitedBlocks = (mcpLimitedRes.result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  const mcpLimited = JSON.parse(mcpLimitedBlocks[0]?.text ?? "null") as Array<{ id: string }>
  assert.equal(cliLimited.length, 5)
  assert.deepEqual(mcpLimited, cliLimited)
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

test("a memory without an explicit or body date falls back to today instead of empty date or mem__ id", async () => {
  const store = new MemoryStore()
  const clock = (): Date => new Date("2026-12-26T17:45:00.000Z")
  const engine = new MemoryEngine(store, clock)

  const added = await engine.add({
    title: "Plain body without front matter date",
    tags: ["rattorney"],
    body: "Observed behavior without front matter or Created line.",
  })

  assert.equal(added.date, "2026-12-26")
  assert.equal(added.id, "mem_2026-12-26_plain-body-without-front-matter-date")
  assert.ok(!added.id.startsWith("mem__"))
})

test("memory kind is stored, parsed from front matter, filtered in CLI/MCP, exported, and invalid kinds are refused", async (t) => {
  const store = new MemoryStore()
  const clock = (): Date => new Date("2026-12-26T18:00:00.000Z")
  const engine = new MemoryEngine(store, clock)

  const decision = await engine.add({
    title: "Use split store for local contracts",
    kind: "decision",
    tags: ["rattorney"],
    body: "Keep session contracts in local SQLite.",
  })
  const mechanism = await engine.add({
    body: "---\ntitle: Linux execve preserves starttime\ndate: 2026-12-26\nkind: mechanism\ntags: [linux]\n---\n\nDetails.\n",
  })
  assert.equal(decision.kind, "decision")
  assert.equal(mechanism.kind, "mechanism")

  assert.deepEqual(
    (await engine.list({ kind: "decision" })).map((doc) => doc.value.id),
    [decision.id],
  )
  assert.deepEqual(
    (await engine.search({ query: "execve", kind: "mechanism" })).map((doc) => doc.value.id),
    [mechanism.id],
  )
  assert.deepEqual(await engine.search({ query: "execve", kind: "preference" }), [])

  // CLI add / list / search with --kind and refusal of invalid --kind.
  const cliAdded = await captureCli(
    ["memory", "add", "--title", "The developer prefers concise replies", "--kind", "preference", "--date", "2026-12-26", "--body", "Short evidence-first replies."],
    store,
  )
  assert.match(cliAdded, /mem_2026-12-26_the-developer-prefers-concise-replies/)
  const cliListed = await captureCli(["memory", "list", "--kind", "preference"], store)
  assert.match(cliListed, /1 memories/)
  assert.match(cliListed, /\(preference\)/)

  // MCP add / list / search with kind and refusal of unknown kind.
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    memories: engine,
    defaultSession: "ses_kind",
    warn: () => {},
  }
  const callMcp = async (name: string, args: Record<string, unknown>): Promise<JsonRpcResponse> =>
    (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )) as JsonRpcResponse

  const badAdd = await callMcp("add_memory", { title: "Bad", kind: "todo", body: "Not a valid kind." })
  assert.equal(badAdd.result, undefined)
  assert.equal(badAdd.error?.code, -32602)
  assert.match(badAdd.error?.message ?? "", /Unknown memory kind "todo".*decision, mechanism, preference, episode/)

  const epAdd = await callMcp("add_memory", { title: "Incident episode", kind: "episode", body: "What happened." })
  const epSummary = JSON.parse(
    ((epAdd.result as { content?: Array<{ text?: string }> }).content?.[0]?.text) ?? "null",
  ) as { kind?: string }
  assert.equal(epSummary.kind, "episode")

  const mcpByKind = await callMcp("list_memories", { kind: "episode" })
  const epList = JSON.parse(
    ((mcpByKind.result as { content?: Array<{ text?: string }> }).content?.[0]?.text) ?? "null",
  ) as Array<{ id: string; kind?: string }>
  assert.equal(epList.length, 1)
  assert.equal(epList[0]?.kind, "episode")

  // Export preserves kind in index.json.
  const out = mkdtempSync(join(tmpdir(), "rattorney-memory-kind-export-"))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  await captureCli(["memory", "export", "--out", out], store)
  const catalog = JSON.parse(readFileSync(join(out, "index.json"), "utf8")) as {
    memories: Array<{ id: string; kind?: string }>
  }
  assert.equal(catalog.memories.find((entry) => entry.id === decision.id)?.kind, "decision")
})

test("superseded memories are omitted from default list and search unless includeSuperseded is set, while export keeps all", async (t) => {
  const store = new MemoryStore()
  const clock = (): Date => new Date("2026-12-26T18:10:00.000Z")
  const engine = new MemoryEngine(store, clock)

  const oldMem = await engine.add({
    title: "Old caching design",
    kind: "decision",
    date: "2026-12-20",
    tags: ["cache", "legacy"],
    body: "Old caching design uses fixed TTL.",
  })
  // Superseding memory has DIFFERENT tags and kind to prove cross-tag supersession still hides oldMem.
  const newMem = await engine.add({
    title: "Current caching design",
    kind: "mechanism",
    date: "2026-12-26",
    tags: ["cache-v2"],
    body: "New caching design uses delta feed.",
    supersedes: [oldMem.id],
  })

  // Engine defaults omit oldMem (even when filtering by a tag only oldMem carries).
  assert.deepEqual((await engine.list()).map((doc) => doc.value.id), [newMem.id])
  assert.deepEqual((await engine.list({ tags: ["legacy"] })).map((doc) => doc.value.id), [])
  assert.deepEqual(
    (await engine.list({ tags: ["legacy"], includeSuperseded: true })).map((doc) => doc.value.id),
    [oldMem.id],
  )
  assert.deepEqual((await engine.search({ query: "caching design" })).map((doc) => doc.value.id), [newMem.id])
  assert.deepEqual(
    (await engine.search({ query: "caching design", includeSuperseded: true })).map((doc) => doc.value.id),
    [newMem.id, oldMem.id],
  )

  // CLI defaults omit oldMem; --include-superseded brings it back.
  const cliDefaultList = await captureCli(["memory", "list", "--as-json"], store)
  assert.deepEqual((JSON.parse(cliDefaultList) as Array<{ id: string }>).map((m) => m.id), [newMem.id])
  const cliAllList = await captureCli(["memory", "list", "--include-superseded", "--as-json"], store)
  assert.deepEqual(
    (JSON.parse(cliAllList) as Array<{ id: string }>).map((m) => m.id),
    [oldMem.id, newMem.id],
  )
  const cliDefaultSearch = await captureCli(["memory", "search", "caching design", "--as-json"], store)
  assert.deepEqual((JSON.parse(cliDefaultSearch) as Array<{ id: string }>).map((m) => m.id), [newMem.id])
  const cliAllSearch = await captureCli(
    ["memory", "search", "--include-superseded", "caching design", "--as-json"],
    store,
  )
  assert.deepEqual(
    (JSON.parse(cliAllSearch) as Array<{ id: string }>).map((m) => m.id),
    [newMem.id, oldMem.id],
  )

  // MCP defaults omit oldMem; includeSuperseded: true returns both.
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    memories: engine,
    defaultSession: "ses_sup",
    warn: () => {},
  }
  const callJson = async (name: string, args: Record<string, unknown>): Promise<Array<{ id: string }>> => {
    const res = (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      deps,
    )) as JsonRpcResponse
    return JSON.parse(((res.result as { content?: Array<{ text?: string }> }).content?.[0]?.text) ?? "[]") as Array<{
      id: string
    }>
  }
  assert.deepEqual((await callJson("list_memories", {})).map((m) => m.id), [newMem.id])
  assert.deepEqual(
    (await callJson("list_memories", { includeSuperseded: true })).map((m) => m.id),
    [oldMem.id, newMem.id],
  )
  assert.deepEqual((await callJson("search_memories", { query: "caching design" })).map((m) => m.id), [newMem.id])
  assert.deepEqual(
    (await callJson("search_memories", { query: "caching design", includeSuperseded: true })).map((m) => m.id),
    [newMem.id, oldMem.id],
  )

  // Export keeps the entire historical archive including superseded memories.
  const out = mkdtempSync(join(tmpdir(), "rattorney-memory-sup-export-"))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const exported = await captureCli(["memory", "export", "--out", out], store)
  assert.match(exported, /Exported 2 memories/)
})
}
