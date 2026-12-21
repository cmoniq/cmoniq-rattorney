import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { defaultConfig, defaultSqlitePath, loadConfig, saveConfig } from "../src/index.js"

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
