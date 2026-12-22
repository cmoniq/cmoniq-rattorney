import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  charterPath,
  configPath,
  initCharter,
  loadCharter,
  loadConfig,
  loadCommitFormatConfig,
  MemoryStore,
  readWorktreeConfig,
  saveConfig,
} from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

/**
 * Proves TST-RAT-154: the configurations of the attorney are JSON, the legacy TOML files are
 * refused with the way out, and the migration writes the JSON file of an old installation.
 *
 * Every case works in a temporary directory: the configuration of the real user is never read
 * and never written.
 */

/** A temporary directory that holds the configuration of the user. */
function tempConfigDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-config-json-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A temporary repository that holds the configuration of a repository. */
function tempRepo(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-repo-json-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Run the CLI with the configuration of the user in a temporary directory. */
async function runConfigCli(
  argv: string[],
  configDir: string,
): Promise<{ code: number; out: string; err: string }> {
  const previous = process.env.RATTORNEY_CONFIG_DIR
  process.env.RATTORNEY_CONFIG_DIR = configDir
  try {
    return await runCliCapture(argv, new MemoryStore())
  } finally {
    if (previous === undefined) delete process.env.RATTORNEY_CONFIG_DIR
    else process.env.RATTORNEY_CONFIG_DIR = previous
  }
}

test("TST-RAT-154: the configuration of the user is written as JSON and read back", (t) => {
  const dir = tempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }

  const file = saveConfig(loadConfig(env), env)

  assert.equal(file, configPath(env))
  assert.equal(file.endsWith("config.json"), true)
  assert.equal(existsSync(join(dir, "config.toml")), false)
  const document = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
  assert.equal(typeof document["store"], "object")
})

test("TST-RAT-154: the charter of the user is written as JSON and read back", (t) => {
  const dir = tempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }

  const { path, created } = initCharter(env)

  assert.equal(created, true)
  assert.equal(path, charterPath(env))
  assert.equal(path.endsWith("charter.json"), true)
  assert.equal(existsSync(join(dir, "charter.toml")), false)
  assert.ok(loadCharter(env).clauses.length > 0)
})

test("TST-RAT-154: the configuration of a repository is read as JSON", (t) => {
  const repo = tempRepo(t)
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: ["artifacts"], link_dirs: ["shared"], isolated_branches: [] }),
    "utf8",
  )

  const config = readWorktreeConfig(repo)

  assert.deepEqual([...config.copyDirs], ["artifacts"])
  assert.deepEqual([...config.linkDirs], ["shared"])
})

test("TST-RAT-154: the commit format of a repository is read as JSON", (t) => {
  const repo = tempRepo(t)
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "commit-format.json"),
    JSON.stringify({ mode: "pattern", pattern: "^JIRA-[0-9]+: .+" }),
    "utf8",
  )

  const config = loadCommitFormatConfig(repo, { RATTORNEY_CONFIG_DIR: tempConfigDir(t) })

  assert.equal(config?.mode, "pattern")
})

test("TST-RAT-154: a legacy TOML configuration is refused with the way out", (t) => {
  const dir = tempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  writeFileSync(join(dir, "config.toml"), '[store]\nbackend = "remote"\n', "utf8")

  assert.throws(
    () => loadConfig(env),
    (err: Error) => {
      assert.match(err.message, /REFUSED/)
      assert.match(err.message, /config\.toml/)
      assert.match(err.message, /rattorney config migrate --apply/)
      return true
    },
  )
})

test("TST-RAT-154: a legacy TOML charter is refused with the way out", (t) => {
  const dir = tempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  writeFileSync(join(dir, "charter.toml"), "schema_version = 1\n", "utf8")

  assert.throws(
    () => loadCharter(env),
    (err: Error) => {
      assert.match(err.message, /REFUSED/)
      assert.match(err.message, /charter\.toml/)
      assert.match(err.message, /rattorney config migrate --apply/)
      return true
    },
  )
})

test("TST-RAT-154: a legacy TOML worktree configuration of a repository is refused", (t) => {
  const repo = tempRepo(t)
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(join(repo, ".rattorney", "worktree.toml"), 'copy_dirs = ["artifacts"]\n', "utf8")

  assert.throws(
    () => readWorktreeConfig(repo),
    (err: Error) => {
      assert.match(err.message, /REFUSED/)
      assert.match(err.message, /rattorney config migrate --apply/)
      return true
    },
  )
})

test("TST-RAT-154: a legacy TOML commit format of a repository is refused", (t) => {
  const repo = tempRepo(t)
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(join(repo, ".rattorney", "commit-format.toml"), 'mode = "pattern"\n', "utf8")

  assert.throws(
    () => loadCommitFormatConfig(repo, { RATTORNEY_CONFIG_DIR: tempConfigDir(t) }),
    (err: Error) => {
      assert.match(err.message, /REFUSED/)
      assert.match(err.message, /rattorney config migrate --apply/)
      return true
    },
  )
})

test("TST-RAT-154: the migration writes the JSON file of the user and moves the TOML aside", async (t) => {
  const dir = tempConfigDir(t)
  writeFileSync(
    join(dir, "config.toml"),
    '[store]\nbackend = "remote"\nremote_url = "http://127.0.0.1:8787"\n',
    "utf8",
  )

  const result = await runConfigCli(["config", "migrate", "--apply", "--json"], dir)

  assert.equal(result.code, 0, result.err)
  const payload = JSON.parse(result.out) as { results: Array<{ outcome: string; json: string }> }
  assert.ok(payload.results.some((entry) => entry.outcome === "written"))
  const written = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
    store: { backend: string; remote_url: string }
  }
  assert.equal(written.store.backend, "remote")
  assert.equal(written.store.remote_url, "http://127.0.0.1:8787")
  assert.equal(existsSync(join(dir, "config.toml")), false)
  assert.equal(existsSync(join(dir, "config.toml.migrated")), true)
  // The migrated configuration is the one that is read now.
  assert.equal(loadConfig({ RATTORNEY_CONFIG_DIR: dir }).store.backend, "remote")
})

test("TST-RAT-154: the migration writes the JSON files of a repository", async (t) => {
  const dir = tempConfigDir(t)
  const repo = tempRepo(t)
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(join(repo, ".rattorney", "worktree.toml"), 'copy_dirs = ["artifacts"]\n', "utf8")
  writeFileSync(
    join(repo, ".rattorney", "commit-format.toml"),
    'mode = "pattern"\npattern = "^JIRA-[0-9]+: .+"\n',
    "utf8",
  )

  const result = await runConfigCli(["config", "migrate", "--apply", "--repo", repo, "--json"], dir)

  assert.equal(result.code, 0, result.err)
  assert.equal(existsSync(join(repo, ".rattorney", "worktree.json")), true)
  assert.equal(existsSync(join(repo, ".rattorney", "commit-format.json")), true)
  assert.deepEqual([...readWorktreeConfig(repo).copyDirs], ["artifacts"])
})

test("TST-RAT-154: the config commands answer with JSON", async (t) => {
  const dir = tempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }

  const show = await runConfigCli(["config", "show", "--json"], dir)
  assert.equal(show.code, 0, show.err)
  const shown = JSON.parse(show.out) as { features: Record<string, boolean> }
  assert.equal(shown.features["worktrees"], false)

  const feature = await runConfigCli(["config", "feature", "worktrees", "true", "--json"], dir)
  assert.equal(feature.code, 0, feature.err)
  const toggled = JSON.parse(feature.out) as { features: Record<string, boolean> }
  assert.equal(toggled.features["worktrees"], true)

  const set = await runConfigCli(["config", "set", "store.backend", "remote", "--json"], dir)
  assert.equal(set.code, 0, set.err)
  const stored = JSON.parse(set.out) as { store: { backend: string } }
  assert.equal(stored.store.backend, "remote")
  assert.equal(loadConfig(env).store.backend, "remote")
})

test("TST-RAT-154: the config commands refuse what they cannot do", async (t) => {
  const dir = tempConfigDir(t)

  const unknownKey = await runConfigCli(["config", "set", "store.backnd", "remote"], dir)
  assert.notEqual(unknownKey.code, 0)
  assert.match(unknownKey.err, /store\.backend/)

  const unknownFeature = await runConfigCli(["config", "feature", "bogus", "true"], dir)
  assert.notEqual(unknownFeature.code, 0)
  assert.match(unknownFeature.err, /bogus/)
})

test("TST-RAT-154: RATTORNEY_STORE_TIMEOUT_MS obeys env > config > default and rejects invalid values", (t) => {
  const dir = tempConfigDir(t)
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ store: { backend: "local", timeout_ms: 12000 } }),
    "utf8",
  )

  // Env beats config.json.
  assert.equal(
    loadConfig({ RATTORNEY_CONFIG_DIR: dir, RATTORNEY_STORE_TIMEOUT_MS: "25000" }).store.timeout_ms,
    25000,
  )

  // Config.json beats default when env is absent or blank.
  assert.equal(loadConfig({ RATTORNEY_CONFIG_DIR: dir }).store.timeout_ms, 12000)
  assert.equal(
    loadConfig({ RATTORNEY_CONFIG_DIR: dir, RATTORNEY_STORE_TIMEOUT_MS: "   " }).store.timeout_ms,
    12000,
  )

  // Default applies when neither env nor config.json specifies timeout_ms.
  const emptyDir = tempConfigDir(t)
  assert.equal(loadConfig({ RATTORNEY_CONFIG_DIR: emptyDir }).store.timeout_ms, 5000)

  // Invalid env values throw explicitly rather than producing NaN or falling back silently.
  for (const bad of ["abc", "0", "-500", "Infinity"]) {
    assert.throws(
      () => loadConfig({ RATTORNEY_CONFIG_DIR: dir, RATTORNEY_STORE_TIMEOUT_MS: bad }),
      /RATTORNEY_STORE_TIMEOUT_MS/,
    )
    assert.throws(
      () => loadConfig({ RATTORNEY_CONFIG_DIR: emptyDir, RATTORNEY_STORE_TIMEOUT_MS: bad }),
      /RATTORNEY_STORE_TIMEOUT_MS/,
    )
  }
})
