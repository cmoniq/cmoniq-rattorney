import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditCharter, charterPath, configPath, createSessionContractTool, DEFAULT_FEATURES, handleRattorneyMcpRequest, initCharter, loadCharter, loadCommitFormatConfig, loadConfig, loadFeatures, MemoryStore, mergeFeatures, readWorktreeConfig, RequestContractEngine, runCli, saveConfig, validateCharter, WorkEngine } from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"
import { writeCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { initScratchRepo } from "./cli-helpers.js"

// --- config-json.test.ts ---
{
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
}

// --- features.test.ts ---
{
/**
 * Proves TST-RAT-148: individual boolean feature toggles, readBudget/4-ears coupling to `requests`,
 * `commitFormat => commitGate` invariant, and enforcement across config, charter, CLI, MCP, and adapters.
 */

function withTempConfigDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-features-"))
  const prev = process.env.RATTORNEY_CONFIG_DIR
  process.env.RATTORNEY_CONFIG_DIR = dir
  t.after(() => {
    if (prev === undefined) delete process.env.RATTORNEY_CONFIG_DIR
    else process.env.RATTORNEY_CONFIG_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test("TST-RAT-148: default features, precedence, and commitFormat=>commitGate invariant", (t) => {
  const dir = withTempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }

  assert.deepEqual(loadFeatures(env), DEFAULT_FEATURES)
  assert.equal(DEFAULT_FEATURES.commitFormat, false)
  assert.equal(DEFAULT_FEATURES.reqcoonLookup, true)

  // Inhibits commitFormat=true when commitGate=false.
  assert.throws(
    () => mergeFeatures({ commitGate: false, commitFormat: true }),
    /commitFormat.*cannot be enabled while "commitGate" is disabled/,
  )
  const badCharter = validateCharter({
    schema_version: 1,
    features: { commitGate: false, commitFormat: true },
  })
  assert.ok(badCharter.errors.some((e) => e.includes("commitFormat")))

  // Rejects unknown keys and non-boolean values.
  const unknownKey = validateCharter({
    schema_version: 1,
    features: { bogusFlag: true },
  })
  assert.ok(unknownKey.errors.some((e) => e.includes('Unknown feature "bogusFlag"')))

  // Precedence: defaults -> charter.json -> config.json.
  writeFileSync(
    charterPath(env),
    JSON.stringify({ schema_version: 1, features: { tasks: false, incidents: false } }),
    "utf8",
  )
  assert.equal(loadFeatures(env).tasks, false)
  assert.equal(loadFeatures(env).incidents, false)

  const cfg = loadConfig(env)
  saveConfig({ ...cfg, features: { tasks: true, commitFormat: true } }, env)
  const effective = loadFeatures(env)
  assert.equal(effective.tasks, true)
  assert.equal(effective.incidents, false)
  assert.equal(effective.commitFormat, true)
})

test("TST-RAT-148: charter filters disabled feature clauses cleanly and adds commit.format-gate when enabled", (t) => {
  const dir = withTempConfigDir(t)
  const registryPath = join(dir, "cmoniq-tools.json")
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } },
  })
  const env = { RATTORNEY_CONFIG_DIR: dir, CMONIQ_TOOLS_FILE: registryPath }

  saveConfig(
    {
      ...loadConfig(env),
      features: { requests: false, commitGate: false, commitFormat: false },
    },
    env,
  )
  const minimalCharter = loadCharter(env)
  assert.equal(minimalCharter.clauses.length, 0)
  assert.deepEqual(auditCharter(minimalCharter), [])

  assert.equal(
    loadCharter({ RATTORNEY_CONFIG_DIR: dir, CMONIQ_TOOLS_FILE: registryPath }).clauses.some(
      (c) => c.id === "contract.requirement-search",
    ),
    false,
  )

  saveConfig(
    {
      ...loadConfig(env),
      features: { requests: true, reqcoonLookup: true, commitGate: true, commitFormat: true },
    },
    env,
  )
  assert.equal(loadCharter(env).clauses.some((c) => c.id === "contract.requirement-search"), true)

  saveConfig(
    {
      ...loadConfig(env),
      features: { requests: true, reqcoonLookup: false, commitGate: true, commitFormat: true },
    },
    env,
  )
  const customCharter = loadCharter(env)
  assert.equal(customCharter.clauses.some((c) => c.id === "contract.requirement-search"), false)
  assert.equal(customCharter.clauses.some((c) => c.id === "contract.reads-before-reading"), true)
  assert.equal(customCharter.clauses.some((c) => c.id === "commit.format-gate"), true)
  const audit = auditCharter(customCharter)
  assert.equal(audit.some((f) => f.kind === "unknown-enforcer" || f.kind === "disabled-enforced"), false)
})

test("TST-RAT-148: CLI config show/set redacts secrets, enforces invariants, and gates disabled CLI groups", async (t) => {
  const dir = withTempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  const store = new MemoryStore()

  const fixturePw = ["fixture", "pw", "value"].join("-")
  const fixtureTok = ["fixture", "tok", "value"].join("-")
  saveConfig(
    {
      ...loadConfig(env),
      store: { ...loadConfig(env).store, password: fixturePw, api_token: fixtureTok },
    },
    env,
  )

  const shown = await runCliCapture(["config", "show", "--as-json"], store)
  assert.equal(shown.code, 0)
  assert.equal(shown.out.includes(fixturePw), false)
  assert.equal(shown.out.includes(fixtureTok), false)
  const parsed = JSON.parse(shown.out) as { store: { password: string; api_token: string }; features: Record<string, boolean> }
  assert.equal(parsed.store.password, "[redacted]")
  assert.equal(parsed.store.api_token, "[redacted]")
  assert.equal(parsed.features.commitFormat, false)

  // Refuses enabling commitFormat while disabling commitGate.
  const invalid = await runCliCapture(["config", "set", "--commit-gate", "false", "--commit-format", "true"], store)
  assert.equal(invalid.code, 1)
  assert.match(invalid.err, /commitFormat/)

  // Disable tasks, incidents, memories, requests, commitGate.
  const updated = await runCliCapture(
    [
      "config",
      "set",
      "--tasks",
      "false",
      "--incidents",
      "false",
      "--memories",
      "false",
      "--requests",
      "false",
      "--commit-gate",
      "false",
    ],
    store,
  )
  assert.equal(updated.code, 0)

  // Disabled command groups refuse with actionable enable hint; --help stays available.
  const taskBlocked = await runCliCapture(["task", "list"], store)
  assert.equal(taskBlocked.code, 1)
  assert.match(taskBlocked.err, /--tasks true/)

  const incBlocked = await runCliCapture(["incident", "list"], store)
  assert.equal(incBlocked.code, 1)
  assert.match(incBlocked.err, /--incidents true/)

  const memBlocked = await runCliCapture(["memory", "list"], store)
  assert.equal(memBlocked.code, 1)
  assert.match(memBlocked.err, /--memories true/)

  const reqBlocked = await runCliCapture(["request", "status", "--session", "s1"], store)
  assert.equal(reqBlocked.code, 1)
  assert.match(reqBlocked.err, /--requests true/)

  assert.equal(await runCli(["task", "--help"], store), 0)

  // With commitGate=false, pre-commit hook passes without approval token even for an agent session.
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const prevSess = process.env.RATTORNEY_SESSION_ID
  process.env.RATTORNEY_SESSION_ID = "ses_agent"
  t.after(() => {
    if (prevSess === undefined) delete process.env.RATTORNEY_SESSION_ID
    else process.env.RATTORNEY_SESSION_ID = prevSess
  })
  assert.equal(await runCli(["hook", "pre-commit", "--repo", repo], store), 0)
  assert.equal(configPath(env).endsWith("config.json"), true)
})

test("TST-RAT-148: the pipelineWait toggle is off by default and the config commands write it", async (t) => {
  const dir = withTempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  const store = new MemoryStore()

  // Off by default, in the configuration and in the charter.
  assert.equal(DEFAULT_FEATURES.pipelineWait, false)
  assert.equal(loadFeatures(env).pipelineWait, false)

  const shown = await runCliCapture(["config", "show", "--as-json"], store)
  assert.equal(shown.code, 0)
  const parsed = JSON.parse(shown.out) as { features: Record<string, boolean> }
  assert.equal(parsed.features.pipelineWait, false)

  // The charter of the user carries the toggle as well.
  writeFileSync(
    charterPath(env),
    `${JSON.stringify({ schema_version: 1, features: { pipelineWait: true }, clauses: [] }, null, 2)}\n`,
  )
  assert.equal(loadFeatures(env).pipelineWait, true)

  // `config feature` writes the toggle.
  const turnedOn = await runCliCapture(["config", "feature", "pipelineWait", "true"], store)
  assert.equal(turnedOn.code, 0)
  assert.equal(loadFeatures(env).pipelineWait, true)

  // `config set` writes the toggle too; the configuration wins over the charter.
  const turnedOff = await runCliCapture(["config", "set", "--pipeline-wait", "false"], store)
  assert.equal(turnedOff.code, 0)
  assert.equal(loadFeatures(env).pipelineWait, false)

  // A value that is not a boolean is refused.
  const refused = await runCliCapture(["config", "set", "--pipeline-wait", "maybe"], store)
  assert.equal(refused.code, 2)
  assert.match(refused.err, /--pipeline-wait/)
})

test("TST-RAT-148: MCP server filters tools/list, adjusts read_request schema, and refuses disabled tools/call", async () => {
  const store = new MemoryStore()
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mcp_feat",
    features: { tasks: false, incidents: false, memories: false, reqcoonLookup: false },
  }

  const listed = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  const tools = (listed?.result as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools
  const names = tools.map((tool) => tool.name)
  assert.ok(names.includes("read_request"))
  assert.equal(names.includes("list_tasks"), false)
  assert.equal(names.includes("list_incidents"), false)
  assert.equal(names.includes("get_incident"), false)
  assert.equal(names.includes("add_memory"), false)

  // read_request keeps 4-ears fields while omitting disabled requirements/taskId/incidentId.
  const readReq = tools.find((tool) => tool.name === "read_request")!
  const topProps = readReq.inputSchema?.properties ?? {}
  assert.ok("facts" in topProps && "self-disclosure" in topProps && "mood" in topProps)
  const itemProps = (
    topProps.requests as { items?: { properties?: Record<string, unknown> } }
  ).items?.properties ?? {}
  assert.ok("higher-goal" in itemProps)
  assert.equal("requirements" in itemProps, false)
  assert.equal("taskId" in itemProps, false)
  assert.equal("incidentId" in itemProps, false)

  // Calling a disabled tool returns an explicit JSON-RPC error.
  const denied = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tasks", arguments: {} } },
    deps,
  )
  assert.equal(denied?.error?.code, -32002)
  assert.match(denied?.error?.message ?? "", /--tasks true/)

  const deniedIncident = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_incident", arguments: { id: "inc:1" } } },
    deps,
  )
  assert.equal(deniedIncident?.error?.code, -32002)
  assert.match(deniedIncident?.error?.message ?? "", /--incidents true/)
})

test("TST-RAT-148: session-contract-tool and OpenCode adapter respect feature toggles", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const disabledTool = createSessionContractTool({ engine, store, enabled: false })
  await disabledTool.handle({ kind: "prompt", ide: "opencode", sessionId: "s_off", prompt: "do work", origin: "user", marks: [], ideDetails: {}, sources: {} })
  assert.equal(await engine.governingRecord("s_off"), undefined)
  const actions = await disabledTool.handle({
    kind: "tool.before",
    ide: "opencode",
    sessionId: "s_off",
    tool: "edit",
    path: "/repo/a.ts",
  })
  assert.deepEqual(actions, [])
})

test("TST-RAT-148: worktrees toggle defaults false and controls the worktree.linked-session charter clause", async (t) => {
  const dir = withTempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  const store = new MemoryStore()

  assert.equal(DEFAULT_FEATURES.worktrees, false)
  assert.equal(loadFeatures(env).worktrees, false)
  assert.equal(loadCharter(env).clauses.some((c) => c.id === "worktree.linked-session"), false)

  const enabled = await runCliCapture(["config", "set", "--worktrees", "true", "--as-json"], store)
  assert.equal(enabled.code, 0)
  assert.equal(loadFeatures(env).worktrees, true)
  const charter = loadCharter(env)
  assert.equal(charter.clauses.some((c) => c.id === "worktree.linked-session"), true)
  assert.equal(
    auditCharter(charter).some((f) => f.kind === "unknown-enforcer" || f.kind === "disabled-enforced"),
    false,
  )

  const disabled = await runCliCapture(["config", "set", "--worktrees", "false", "--as-json"], store)
  assert.equal(disabled.code, 0)
  assert.equal(loadFeatures(env).worktrees, false)
  assert.equal(loadCharter(env).clauses.some((c) => c.id === "worktree.linked-session"), false)
})

test("TST-RAT-148: the documentation warning is off by default and needs the commit format", async (t) => {
  const dir = withTempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  const store = new MemoryStore()

  assert.equal(DEFAULT_FEATURES.documentationWarning, false)
  assert.equal(loadFeatures(env).documentationWarning, false)

  // The warning reads the headers of the commits: without the commit format it stays off.
  assert.throws(
    () => mergeFeatures({ commitFormat: false, documentationWarning: true }),
    /documentationWarning.*cannot be enabled while "commitFormat" is disabled/,
  )
  assert.throws(
    () => mergeFeatures({ commitGate: false, commitFormat: true, documentationWarning: true }),
    /commitFormat.*cannot be enabled while "commitGate" is disabled/,
  )

  const refused = await runCliCapture(["config", "set", "--documentation-warning", "true"], store)
  assert.equal(refused.code, 1)
  assert.match(refused.err, /documentationWarning/)

  const enabled = await runCliCapture(
    ["config", "set", "--commit-format", "true", "--documentation-warning", "true", "--as-json"],
    store,
  )
  assert.equal(enabled.code, 0)
  assert.equal(loadFeatures(env).documentationWarning, true)

  const disabled = await runCliCapture(
    ["config", "set", "--documentation-warning", "false", "--as-json"],
    store,
  )
  assert.equal(disabled.code, 0)
  assert.equal(loadFeatures(env).documentationWarning, false)
})

test("TST-RAT-148: the sources of the fields of a message are on by default and the CLI writes the toggle", async (t) => {
  const dir = withTempConfigDir(t)
  const env = { RATTORNEY_CONFIG_DIR: dir }
  const store = new MemoryStore()

  assert.equal(DEFAULT_FEATURES.promptProvenance, true)
  assert.equal(loadFeatures(env).promptProvenance, true)

  const disabled = await runCliCapture(["config", "set", "--prompt-provenance", "false", "--as-json"], store)
  assert.equal(disabled.code, 0, disabled.err)
  assert.equal(loadFeatures(env).promptProvenance, false)

  const enabled = await runCliCapture(["config", "set", "--prompt-provenance", "true", "--as-json"], store)
  assert.equal(enabled.code, 0, enabled.err)
  assert.equal(loadFeatures(env).promptProvenance, true)
})
}
