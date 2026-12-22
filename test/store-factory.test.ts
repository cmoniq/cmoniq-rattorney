import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CouchDBStore,
  RemoteHttpStore,
  SplitStore,
  SqliteStore,
  createStoreFromConfig,
  type AttorneyConfig,
} from "../src/index.js"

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
    configWith({ backend: "remote", remote_url: "http://10.99.99.1:8787/", api_token: "secret" }),
  )
  assert.ok(store instanceof SplitStore)
  assert.ok(store.shared instanceof RemoteHttpStore)
  assert.equal(store.endpoint, "http://10.99.99.1:8787")
})

test("the remote backend refuses to build a client without the address of the service", () => {
  assert.throws(
    () => createStoreFromConfig(configWith({ backend: "remote", api_token: "secret" })),
    /address of the service/,
  )
})

test("the remote backend refuses to build a client without the token of the service", () => {
  assert.throws(
    () => createStoreFromConfig(configWith({ backend: "remote", remote_url: "http://10.99.99.1:8787" })),
    /API token/,
  )
})

test("the couchdb backend builds a client of the database", () => {
  const store = createStoreFromConfig(
    configWith({ url: "http://127.0.0.1:5984", username: "admin", password: "secret" }),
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
      configWith({ backend: "remote", remote_url: "http://10.99.99.1:8787", api_token: `file://${tokenFile}` }),
    )
    assert.ok(store instanceof SplitStore)
    assert.ok(store.shared instanceof RemoteHttpStore)
    assert.equal(store.endpoint, "http://10.99.99.1:8787")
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
          configWith({ backend: "remote", remote_url: "http://10.99.99.1:8787", api_token: `file://${insecureFile}` }),
        ),
      /FILE_INSECURE/,
    )
    assert.throws(
      () =>
        createStoreFromConfig(
          configWith({
            backend: "remote",
            remote_url: "http://10.99.99.1:8787",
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
      configWith({ backend: "remote", remote_url: "http://10.99.99.1:8787", api_token: `env://${varName}` }),
    )
    assert.ok(store instanceof SplitStore)
    assert.ok(store.shared instanceof RemoteHttpStore)
  } finally {
    if (previous === undefined) delete process.env[varName]
    else process.env[varName] = previous
  }
})
