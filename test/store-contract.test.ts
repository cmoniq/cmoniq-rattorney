import { type AttorneyConfig, CachedRemoteStore, CouchDBStore, createStoreFromConfig, defaultConfig, defaultSqlitePath, handleRattorneyMcpRequest, loadConfig, MemoryStore, RemoteHttpStore, RequestContractEngine, runCli, saveConfig, SplitStore, SqliteStore, WorkEngine, type Task, type TaskFilter } from "../src/index.js"
import { buildActiveClaimMatcher } from "../src/worktree/claimed-worktrees.js"
import { runStoreOperation } from "../src/adapters/store-rpc.js"
import { createServer } from "node:http"
import { captureStreams } from "./cli-capture.js"
import { storeContract } from "./store-test-contract.js"
import { storeChangeFeedContract } from "./store-test-contract-feed.js"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { memoryRecord, messageRecord } from "./store-test-records.js"

// --- store-contract.test.ts ---
{
/**
 * The store contract, proved against every store of the seam.
 *
 * The in-memory store is the reference: the tests of the whole package run on it. The local
 * SQLite store is the store of the workstation, so it answers the same contract - a caller
 * that holds a store does not know which one it holds.
 *
 * Proves TST-RAT-150 — the system requirements whose proof this suite carries.
 */

storeContract("the in-memory store", () => new MemoryStore())

// The contract runs against the database of the process: the file of the machine is proved
// by `sqlite-store.test.ts`, and a file per check would leave one file behind per check.
storeContract("the local SQLite store", () => new SqliteStore({ path: ":memory:" }))

// The change feed is a contract of its own: the local store does not know it (there is no
// board behind it), and the contract says so instead of failing.
storeChangeFeedContract("the in-memory store", () => new MemoryStore())
storeChangeFeedContract("the local SQLite store", () => new SqliteStore({ path: ":memory:" }))
}

// --- sqlite-store.test.ts ---
{
/**
 * The local SQLite store keeps its records in a file of the machine.
 *
 * The contract of the store is proved elsewhere - here the file itself is the subject: it
 * is created where it was named, it holds the records after the store was closed, and a
 * second store of the same file finds them.
 *
 * Proves TST-RAT-150 — the system requirements whose proof this suite carries.
 */

test("the local store creates the file of the database where it was named", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-sqlite-"))
  const path = join(dir, "nested", "rattorney.db")
  try {
    const store = new SqliteStore({ path })
    await store.init()

    assert.equal(existsSync(path), true)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the records of the local store survive the closing of the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-sqlite-"))
  const path = join(dir, "rattorney.db")
  try {
    const first = new SqliteStore({ path })
    await first.putMessage(messageRecord())
    await first.putMemory(memoryRecord())
    first.close()

    const second = new SqliteStore({ path })
    assert.equal((await second.getMessage(messageRecord().id))?.value.prompt, messageRecord().prompt)
    assert.equal((await second.getMemory(memoryRecord().id))?.value.body, memoryRecord().body)
    second.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the local store answers for its health with the path of its file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-sqlite-"))
  const path = join(dir, "rattorney.db")
  try {
    const store = new SqliteStore({ path })

    const health = await store.health()

    assert.equal(health.ok, true)
    assert.equal(health.backend, "sqlite")
    assert.equal(health.endpoint, path)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
}

// --- store-backend-default.test.ts ---
{
/**
 * The backend a configuration names.
 *
 * The local SQLite database is the default: a fresh installation works without a server.
 * A configuration that names a CouchDB database or a remote service keeps that store -
 * an explicit setting is never dropped in favour of the default.
 *
 * Proves TST-RAT-150 — the system requirements whose proof this suite carries.
 */

/** A configuration directory with a config file of the given store. */
function configDirWith(store: Record<string, unknown>): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-config-"))
  writeFileSync(join(dir, "config.json"), JSON.stringify({ store }), "utf8")
  return { dir, env: { RATTORNEY_CONFIG_DIR: dir } }
}

test("a configuration that names no store is served by the local database", () => {
  const cfg = defaultConfig({})

  assert.equal(cfg.store.backend, "local")
})

test("the local database lives in the state directory of the user", () => {
  const path = defaultSqlitePath({ HOME: "/home/dev" })

  assert.equal(path, "/home/dev/.local/state/rattorney/rattorney.db")
})

test("the state directory of the environment wins over the home directory", () => {
  const path = defaultSqlitePath({ HOME: "/home/dev", XDG_STATE_HOME: "/var/state" })

  assert.equal(path, "/var/state/rattorney/rattorney.db")
})

test("the path of the local database is named by the environment", () => {
  const cfg = defaultConfig({ RATTORNEY_SQLITE_PATH: "/tmp/rattorney.db" })

  assert.equal(cfg.store.local_path, "/tmp/rattorney.db")
})

test("the path of the local database is named by the configuration file", () => {
  const { dir, env } = configDirWith({ backend: "local", local_path: "/tmp/named.db" })
  try {
    const cfg = loadConfig(env)

    assert.equal(cfg.store.backend, "local")
    assert.equal(cfg.store.local_path, "/tmp/named.db")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a configuration that names a CouchDB database keeps the database", () => {
  const cfg = defaultConfig({ RATTORNEY_COUCHDB_URL: "http://board:5984" })

  assert.equal(cfg.store.backend, "couchdb")
  assert.equal(cfg.store.url, "http://board:5984")
})

test("a configuration that names a remote service keeps the service", () => {
  const cfg = defaultConfig({ RATTORNEY_REMOTE_URL: "http://board:8787" })

  assert.equal(cfg.store.backend, "remote")
  assert.equal(cfg.store.remote_url, "http://board:8787")
})

test("a configuration file that names a remote service keeps the service", () => {
  const { dir, env } = configDirWith({ remote_url: "http://board:8787", api_token: "secret" })
  try {
    const cfg = loadConfig(env)

    assert.equal(cfg.store.backend, "remote")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the environment names the backend before the configuration file", () => {
  const { dir, env } = configDirWith({ backend: "couchdb" })
  try {
    const cfg = loadConfig({ ...env, RATTORNEY_STORE_BACKEND: "local" })

    assert.equal(cfg.store.backend, "local")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a backend that no store answers is refused with the names of the stores", () => {
  assert.throws(() => defaultConfig({ RATTORNEY_STORE_BACKEND: "postgres" }), /local.*couchdb.*remote/)
})

/** An empty configuration directory, as a fresh installation has it. */
function emptyConfigDir(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-config-"))
  return { dir, env: { RATTORNEY_CONFIG_DIR: dir } }
}

test("writing the configuration of the local database keeps the local database", () => {
  const { dir, env } = emptyConfigDir()
  try {
    saveConfig(loadConfig(env), env)

    assert.equal(loadConfig(env).store.backend, "local", "a feature toggle must not move the records to CouchDB")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("writing a CouchDB configuration with the default address keeps CouchDB", () => {
  const { dir, env } = configDirWith({ backend: "couchdb" })
  try {
    saveConfig(loadConfig(env), env)

    assert.equal(loadConfig(env).store.backend, "couchdb")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("writing a local configuration that keeps another address names the local backend", () => {
  for (const store of [{ backend: "local", url: "http://db.example:5984" }, { backend: "local", remote_url: "http://board.example:8787" }]) {
    const { dir, env } = configDirWith(store)
    try {
      saveConfig(loadConfig(env), env)

      assert.equal(loadConfig(env).store.backend, "local", JSON.stringify(store))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
}

// --- store-factory.test.ts ---
{
/**
 * A configuration with the given store fields.
 *
 * The factory reads nothing but the configuration, so a test states the configuration and
 * looks at the store that comes out of it.
 * Proves TST-RAT-121 — the system requirements whose proof this suite carries.
 */
function configWith(store: Partial<AttorneyConfig["store"]>): AttorneyConfig {
  return {
    store: {
      backend: "couchdb",
      url: "http://127.0.0.1:5984",
      requests_db: "rattorney_requests",
      approvals_db: "rattorney_approvals",
      tasks_db: "rattorney_tasks",
      incidents_db: "rattorney_incidents",
      memories_db: "rattorney_memories",
      timeout_ms: 5000,
      ...store,
    },
  }
}

test("the remote backend builds a split store with a remote client and carries no database credentials", () => {
  const store = createStoreFromConfig(
    configWith({ backend: "remote", remote_url: "http://192.0.2.10:8787/", api_token: "secret" }),
  )
  assert.ok(store instanceof SplitStore)
  assert.ok(store.shared instanceof RemoteHttpStore)
  assert.equal(store.endpoint, "http://192.0.2.10:8787")
})

test("the remote backend refuses to build a client without the address of the service", () => {
  assert.throws(
    () => createStoreFromConfig(configWith({ backend: "remote", api_token: "secret" })),
    /address of the service/,
  )
})

test("the remote backend refuses to build a client without the token of the service", () => {
  assert.throws(
    () => createStoreFromConfig(configWith({ backend: "remote", remote_url: "http://192.0.2.10:8787" })),
    /API token/,
  )
})

test("the couchdb backend builds a client of the database", () => {
  const fixturePw = ["fixture", "couch", "pw"].join("-")
  const store = createStoreFromConfig(
    configWith({ url: "http://127.0.0.1:5984", username: "admin", password: fixturePw }),
  )
  assert.ok(store instanceof CouchDBStore)
  assert.equal(store.endpoint, "http://127.0.0.1:5984")
})

test("the local backend builds the SQLite store of the machine", () => {
  const store = createStoreFromConfig(
    configWith({ backend: "local", local_path: "/tmp/rattorney-contract/rattorney.db" }),
  )
  assert.ok(store instanceof SqliteStore)
  assert.equal(store.endpoint, "/tmp/rattorney-contract/rattorney.db")
})

test("the remote backend resolves a lockodile file:// reference for api_token", () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-lockodile-"))
  try {
    const tokenFile = join(dir, "api_token")
    writeFileSync(tokenFile, "resolved-remote-token\n", { mode: 0o600 })
    chmodSync(tokenFile, 0o600)
    const store = createStoreFromConfig(
      configWith({ backend: "remote", remote_url: "http://192.0.2.10:8787", api_token: `file://${tokenFile}` }),
    )
    assert.ok(store instanceof SplitStore)
    assert.ok(store.shared instanceof RemoteHttpStore)
    assert.equal(store.endpoint, "http://192.0.2.10:8787")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the remote backend refuses an insecure or missing lockodile file:// reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-lockodile-bad-"))
  try {
    const insecureFile = join(dir, "world_readable")
    writeFileSync(insecureFile, "leaked-token\n", { mode: 0o644 })
    chmodSync(insecureFile, 0o644)
    assert.throws(
      () =>
        createStoreFromConfig(
          configWith({ backend: "remote", remote_url: "http://192.0.2.10:8787", api_token: `file://${insecureFile}` }),
        ),
      /FILE_INSECURE/,
    )
    assert.throws(
      () =>
        createStoreFromConfig(
          configWith({
            backend: "remote",
            remote_url: "http://192.0.2.10:8787",
            api_token: `file://${join(dir, "missing")}`,
          }),
        ),
      /FILE_MISSING/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the remote backend resolves a lockodile env:// reference for api_token", () => {
  const varName = "RATTORNEY_TEST_LOCKODILE_TOKEN"
  const previous = process.env[varName]
  process.env[varName] = "env-resolved-token"
  try {
    const store = createStoreFromConfig(
      configWith({ backend: "remote", remote_url: "http://192.0.2.10:8787", api_token: `env://${varName}` }),
    )
    assert.ok(store instanceof SplitStore)
    assert.ok(store.shared instanceof RemoteHttpStore)
  } finally {
    if (previous === undefined) delete process.env[varName]
    else process.env[varName] = previous
  }
})
}

// --- task-filter-pushdown.test.ts ---
{
function sampleTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    schemaVersion: 1,
    type: "task",
    title: `Task ${id}`,
    status: "open",
    project: "rattorney",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  }
}

async function seedFilterTasks(store: MemoryStore | SqliteStore): Promise<void> {
  await store.putTask(sampleTask("task:plain", { status: "open" }))
  await store.putTask(sampleTask("task:audit", { status: "open", chain: "audit-plans" }))
  await store.putTask(
    sampleTask("task:claimed-audit", {
      status: "ongoing",
      chain: "audit-plans",
      claim: {
        sessionId: "ses-audit",
        claimedAt: "2026-12-30T10:00:00.000Z",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        attempt: 1,
      },
    }),
  )
  await store.putTask(
    sampleTask("task:claimed-human", {
      status: "ongoing",
      chain: "feature-x",
      claim: {
        sessionId: "ses-human",
        claimedAt: "2026-12-30T10:00:00.000Z",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        attempt: 1,
      },
    }),
  )
}

test("claimedOnly and excludeChains work identically across MemoryStore, SqliteStore, RemoteHttpStore, and CachedRemoteStore", async (t) => {
  for (const [label, make] of [
    ["MemoryStore", () => new MemoryStore()],
    ["SqliteStore", () => new SqliteStore({ path: ":memory:" })],
  ] as const) {
    const store = make()
    await store.init()
    await seedFilterTasks(store)

    const nonAudit = (await store.listTasks({ excludeChains: ["audit-plans"] })).map((d) => d.value.id).sort()
    assert.deepEqual(nonAudit, ["task:claimed-human", "task:plain"], `${label}: excludeChains keeps unchained and other-chain tasks`)

    const claimed = (await store.listTasks({ claimedOnly: true })).map((d) => d.value.id).sort()
    assert.deepEqual(claimed, ["task:claimed-audit", "task:claimed-human"], `${label}: claimedOnly returns only claimed tasks`)

    const both = (await store.listTasks({ statuses: ["open", "ongoing"], excludeChains: ["audit-plans"], claimedOnly: true })).map((d) => d.value.id)
    assert.deepEqual(both, ["task:claimed-human"], `${label}: combined filter`)
  }

  // RemoteHttpStore + CachedRemoteStore (online and offline cache fallback).
  const backing = new MemoryStore()
  await seedFilterTasks(backing)
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", async () => {
      const op = (req.url ?? "").replace(/^\/store\//, "")
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {}
      const out = await runStoreOperation(op, body, backing)
      res.writeHead(out.status, { "content-type": "application/json" })
      res.end(JSON.stringify(out.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const port = (server.address() as { port: number }).port
  const cacheDir = mkdtempSync(join(tmpdir(), "rattorney-filter-cache-"))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const remote = new RemoteHttpStore({ url: `http://127.0.0.1:${port}`, token: "tok" })
  const cached = new CachedRemoteStore({ remote, cacheDir, sessionId: "ses-test" })

  assert.deepEqual((await cached.listTasks({ excludeChains: ["audit-plans"] })).map((d) => d.value.id).sort(), ["task:claimed-human", "task:plain"])
  assert.deepEqual((await cached.listTasks({ claimedOnly: true })).map((d) => d.value.id).sort(), ["task:claimed-audit", "task:claimed-human"])
  await cached.listTasks()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  assert.deepEqual((await cached.listTasks({ excludeChains: ["audit-plans"] })).map((d) => d.value.id).sort(), ["task:claimed-human", "task:plain"])
  assert.deepEqual((await cached.listTasks({ claimedOnly: true })).map((d) => d.value.id).sort(), ["task:claimed-audit", "task:claimed-human"])
})

test("CouchDBStore creates partial indexes and pushes claimedOnly and excludeChains into Mango selectors", async (t) => {
  const createdIndexes: Array<{ name: string; fields: string[]; partial?: Record<string, unknown> }> = []
  const findSelectors: Array<Record<string, unknown>> = []
  const mockDocs: Array<Record<string, unknown>> = [
    { _id: "task:unchained", id: "task:unchained", schemaVersion: 1, type: "task", title: "Unchained", status: "open", project: "p", blockedBy: [], verification: [], notes: [], commits: [], requestIds: [], createdAt: "2026-12-31T00:00:01.000Z", updatedAt: "2026-12-31T00:00:01.000Z" },
    { _id: "task:null-chain", id: "task:null-chain", schemaVersion: 1, type: "task", title: "Null chain", status: "open", project: "p", chain: null, blockedBy: [], verification: [], notes: [], commits: [], requestIds: [], createdAt: "2026-12-31T00:00:02.000Z", updatedAt: "2026-12-31T00:00:02.000Z" },
    { _id: "task:feature", id: "task:feature", schemaVersion: 1, type: "task", title: "Feature", status: "open", project: "p", chain: "feature-chain", blockedBy: [], verification: [], notes: [], commits: [], requestIds: [], createdAt: "2026-12-31T00:00:03.000Z", updatedAt: "2026-12-31T00:00:03.000Z" },
    { _id: "task:audit", id: "task:audit", schemaVersion: 1, type: "task", title: "Audit", status: "open", project: "p", chain: "audit-plans", blockedBy: [], verification: [], notes: [], commits: [], requestIds: [], createdAt: "2026-12-31T00:00:04.000Z", updatedAt: "2026-12-31T00:00:04.000Z" },
  ]
  // Faithful CouchDB Mango matcher: `$ne`, `$nin`, and normalized `$not: { field: value }`
  // all require the field to exist in the document (omitted fields never match `$ne`/`$nin`).
  const matchesMango = (doc: Record<string, unknown>, selector: Record<string, unknown>): boolean => {
    for (const [key, cond] of Object.entries(selector)) {
      if (key === "$or") {
        if (!(cond as Array<Record<string, unknown>>).some((branch) => matchesMango(doc, branch))) return false
        continue
      }
      if (key === "$not") {
        const inner = cond as Record<string, unknown>
        const innerKeys = Object.keys(inner)
        if (innerKeys.length === 1 && !Object.prototype.hasOwnProperty.call(doc, innerKeys[0]!)) return false
        if (matchesMango(doc, inner)) return false
        continue
      }
      const hasField = Object.prototype.hasOwnProperty.call(doc, key)
      const val = doc[key]
      if (cond !== null && typeof cond === "object" && !Array.isArray(cond)) {
        const ops = cond as Record<string, unknown>
        for (const [op, arg] of Object.entries(ops)) {
          if (op === "$exists") {
            if (hasField !== Boolean(arg)) return false
          } else if (op === "$ne") {
            if (!hasField || val === arg) return false
          } else if (op === "$nin") {
            if (!hasField || (arg as unknown[]).includes(val)) return false
          } else if (op === "$in") {
            if (!hasField || !(arg as unknown[]).includes(val)) return false
          } else if (op === "$gt") {
            if (!hasField || typeof val !== "string" || val <= String(arg)) return false
          }
        }
      } else if (!hasField || val !== cond) {
        return false
      }
    }
    return true
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {}
      const url = req.url ?? ""
      if (req.method === "PUT") {
        res.writeHead(201, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (url.endsWith("/_index")) {
        const idx = body.index as { fields: string[]; partial_filter_selector?: Record<string, unknown> }
        createdIndexes.push({ name: String(body.name), fields: idx.fields, partial: idx.partial_filter_selector })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ result: "created" }))
        return
      }
      if (url.endsWith("/_find")) {
        const selector = body.selector as Record<string, unknown>
        findSelectors.push(selector)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ docs: mockDocs.filter((doc) => matchesMango(doc, selector)) }))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({}))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const port = (server.address() as { port: number }).port
  const couch = new CouchDBStore({ url: `http://127.0.0.1:${port}` })
  await couch.init()

  const idxNames = createdIndexes.map((i) => i.name)
  assert.ok(idxNames.includes("idx-claimed-status"), `expected idx-claimed-status in ${idxNames.join(", ")}`)
  const nonAuditIdx = createdIndexes.find((i) => i.name === "idx-non-audit-status-v2")
  assert.ok(nonAuditIdx, `expected idx-non-audit-status-v2 in ${idxNames.join(", ")}`)
  assert.deepEqual(nonAuditIdx.partial, {
    type: "task",
    $or: [{ chain: { $exists: false } }, { chain: { $ne: "audit-plans" } }],
  })

  findSelectors.length = 0
  await couch.listTasks({ statuses: ["ongoing", "open", "blocked"], claimedOnly: true })
  assert.equal(findSelectors.length, 3, "claimedOnly with statuses should issue one idx-claimed-status _find query per status")
  assert.deepEqual(
    findSelectors.map((s) => s.status).sort(),
    ["blocked", "ongoing", "open"],
    "each claimedOnly status query must bind status so CouchDB uses idx-claimed-status",
  )
  for (const selector of findSelectors) {
    assert.deepEqual(selector["claim.sessionId"], { $gt: "" })
  }

  findSelectors.length = 0
  await couch.listTasks({ status: "ongoing", claimedOnly: true })
  assert.equal(findSelectors.length, 1, "claimedOnly with single status should issue one indexed _find query")
  assert.equal(findSelectors[0]?.status, "ongoing")
  assert.deepEqual(findSelectors[0]?.["claim.sessionId"], { $gt: "" })

  findSelectors.length = 0
  await couch.listTasks({ claimedOnly: true })
  assert.equal(findSelectors.length, 1, "bare claimedOnly should issue a single indexed _find query")
  assert.deepEqual(findSelectors[0]?.["claim.sessionId"], { $gt: "" })
  assert.equal(findSelectors[0]?.status, undefined)

  findSelectors.length = 0
  const singleExcluded = await couch.listTasks({ excludeChains: ["audit-plans"] })
  assert.equal(findSelectors.length, 1)
  assert.deepEqual(findSelectors[0]?.$or, [{ chain: { $exists: false } }, { chain: { $ne: "audit-plans" } }])
  assert.deepEqual(
    singleExcluded.map((d) => d.value.id),
    ["task:unchained", "task:null-chain", "task:feature"],
    "CouchDB excludeChains must keep unchained, null-chain, and other-chain tasks while excluding audit-plans",
  )

  findSelectors.length = 0
  const multiExcluded = await couch.listTasks({ excludeChains: ["audit-plans", "feature-chain"] })
  assert.equal(findSelectors.length, 1)
  assert.deepEqual(findSelectors[0]?.$or, [{ chain: { $exists: false } }, { chain: { $nin: ["audit-plans", "feature-chain"] } }])
  assert.deepEqual(
    multiExcluded.map((d) => d.value.id),
    ["task:unchained", "task:null-chain"],
    "CouchDB multi-chain excludeChains must keep unchained and null-chain tasks",
  )
})

test("buildActiveClaimMatcher passes claimedOnly=true and default task list / list_tasks push excludeChains=['audit-plans']", async () => {
  const seenFilters: Array<TaskFilter | undefined> = []
  class SpyStore extends MemoryStore {
    override async listTasks(filter?: TaskFilter) {
      seenFilters.push(filter)
      return await super.listTasks(filter)
    }
  }
  const store = new SpyStore()
  await seedFilterTasks(store)

  await buildActiveClaimMatcher(store)
  assert.equal(seenFilters.at(-1)?.claimedOnly, true, "buildActiveClaimMatcher must pass claimedOnly: true")

  seenFilters.length = 0
  const capture = captureStreams()
  try {
    const code = await runCli(["task", "list"], store)
    assert.equal(code, 0)
  } finally {
    capture.restore()
  }
  assert.deepEqual(seenFilters[0]?.excludeChains, ["audit-plans"], "CLI task list must push excludeChains=['audit-plans']")

  seenFilters.length = 0
  const deps = { engine: new RequestContractEngine(store), store, work: new WorkEngine(store), defaultSession: "ses-spy" }
  await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: {} } }, deps)
  assert.deepEqual(seenFilters[0]?.excludeChains, ["audit-plans"], "MCP list_tasks must push excludeChains=['audit-plans']")
})
}
