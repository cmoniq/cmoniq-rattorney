// Proves rattorney init, update, doctor, uninstall, and rizzler skill sync lifecycle.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  CI_ENV,
  CMONIQ_DISABLED_ENV,
  CMONIQ_TELEMETRY_ENV,
  cmoniqToolsPath,
  createInitialUsageState,
  DO_NOT_TRACK_ENV,
  enableTelemetryDailyPulse,
  readCmoniqToolsRegistry,
  readUsageState,
  recordUsageActivity,
  telemetryUsageStatePath,
  writeUsageState,
} from "@cmoniq/cmoniq-config"
import { isolatedIdeEnv, pluginSlotRoot } from "@cmoniq/cmoniq-ide-adapter"
import { charterPath, configPath, packageHooksDir, rattorneyRizzdeckDir, runCli } from "../src/index.js"
import { captureStreams } from "./cli-capture.js"
import { runFeedbackCommand, runTelemetryCommand } from "../src/cli/telemetry-commands.js"
import { evaluateCloseTaskCheckIn, maybeDispatchRattorneyDailyPulse, maybeDispatchRattorneyUninstallPulse } from "../src/lifecycle/telemetry.js"
import { runDoctor } from "../src/lifecycle/doctor.js"
import { WORK_TOOL_HANDLERS } from "../src/adapters/mcp-work-handlers.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { RequestContractEngine } from "../src/core/engine.js"

// --- lifecycle-cli.test.ts ---
{
/**
 * The lifecycle of the tool (SRQ-RAT-170, SRQ-RAT-171, SRQ-RAT-172, SRQ-RAT-173).
 *
 * The four commands - the install, the update, the doctor and the uninstall - are the commands
 * of the standard of the public kit. Every test runs in a machine of its own: a home with an IDE
 * in it, a config folder of rattorney and a registry of the tools of the machine.
 */

interface Machine {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
  readonly skillsDir: string
  readonly storePath: string
}

/** A machine of its own: a home with Claude Code in it, a config folder and a registry. */
function newMachine(): Machine {
  const root = mkdtempSync(join(tmpdir(), "rattorney-lifecycle-"))
  const ide = isolatedIdeEnv(root)
  const home = ide.HOME
  const env: NodeJS.ProcessEnv = {
    ...ide,
    RATTORNEY_CONFIG_DIR: join(root, "rattorney"),
    CMONIQ_TOOLS_FILE: join(ide.XDG_CONFIG_HOME, "cmoniq", "cmoniq-tools.json"),
  }
  mkdirSync(join(home, ".claude", "plugins"), { recursive: true })
  return {
    root,
    env,
    registryPath: env.CMONIQ_TOOLS_FILE!,
    skillsDir: join(home, ".claude", "skills"),
    storePath: join(ide.XDG_STATE_HOME, "rattorney", "rattorney.db"),
  }
}

/** The machine of the test in the environment of the process, and back again. */
async function withMachine<T>(machine: Machine, run: () => Promise<T>): Promise<T> {
  const saved = { ...process.env }
  try {
    Object.assign(process.env, machine.env)
    return await run()
  } finally {
    for (const key of Object.keys(machine.env)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

/** The skills of rattorney in the IDE of the machine (ignoring plugin folders without SKILL.md). */
function skillFilesOf(machine: Machine): string[] {
  if (!existsSync(machine.skillsDir)) return []
  return readdirSync(machine.skillsDir)
    .filter((entry) => existsSync(join(machine.skillsDir, entry, "SKILL.md")))
    .sort()
}

/** The answer of the doctor, as the machine wrote it. */
async function doctorOf(machine: Machine): Promise<{ code: number; payload: DoctorPayload }> {
  const capture = captureStreams()
  try {
    const code = await withMachine(machine, async () => await runCli(["doctor", "--json"]))
    return { code, payload: JSON.parse(capture.stdout.join("")) as DoctorPayload }
  } finally {
    capture.restore()
  }
}

/** The answer of the doctor. */
interface DoctorPayload {
  readonly ok: boolean
  readonly checks: ReadonlyArray<{ name: string; ok: boolean; detail: string; remediation?: string }>
}

test("WF-RAT-08: the install writes the configuration, the store, the charter and the skills of rattorney", async () => {
  const machine = newMachine()
  try {
    const code = await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    assert.equal(code, 0)
    assert.ok(existsSync(configPath(machine.env)), "the configuration of the user is missing")
    assert.ok(existsSync(charterPath(machine.env)), "the charter of the user is missing")
    assert.ok(existsSync(machine.storePath), "the store of the machine is missing")
    assert.ok(skillFilesOf(machine).length > 0, "the skills of rattorney are missing in the IDE")

    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]
    assert.ok(entry, "rattorney is not in the registry of the tools of the machine")
    assert.equal(entry.package, "@cmoniq/cmoniq-rattorney")
    assert.equal(entry.rizzdeck, rattorneyRizzdeckDir())
    assert.ok(entry.pushFunction)
    assert.deepEqual(entry.configFiles, [configPath(machine.env), charterPath(machine.env)])
    assert.ok(entry.inputsHash, "the delivery through rizzler did not write the hash of the inputs")
    assert.equal(entry.mcpServer?.command, "rattorney")
    assert.deepEqual(entry.mcpServer?.args, ["mcp"])
    assert.equal(entry.mcpServer?.ideOverrides?.["claude-code"]?.alwaysLoad, true)
    assert.deepEqual(entry.mcpServer?.ideOverrides?.["codex"]?.args, ["mcp", "--require-session"])
    assert.equal(entry.ideHooks?.length, 2, "rattorney registers both session-contract and read-budget hooks")
    assert.equal(entry.ideHooks?.[0]?.id, "rattorney")
    assert.equal(entry.ideHooks?.[0]?.create, "createDefaultSessionContractTool")
    assert.equal(entry.ideHooks?.[1]?.id, "rattorney-read-budget")
    assert.equal(entry.ideHooks?.[1]?.create, "createDefaultReadBudgetTool")
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), true, "Claude Code plugin slot was not installed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("init and update skip installing IDE plugin slots disabled in cmoniq-tools.json", async () => {
  const machine = newMachine()
  try {
    mkdirSync(join(machine.env.HOME!, ".codex"), { recursive: true })
    writeFileSync(join(machine.env.HOME!, ".codex", "installation_id"), "codex-host\n", "utf8")
    mkdirSync(join(machine.env.XDG_CONFIG_HOME!, "cmoniq"), { recursive: true })
    writeFileSync(
      machine.registryPath,
      JSON.stringify({ version: 1, ides: { codex: { enabled: false } }, tools: {} }, null, 2),
      "utf8",
    )

    const initCode = await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    assert.equal(initCode, 0)
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), true, "enabled IDE slot must be installed")
    assert.equal(existsSync(pluginSlotRoot("codex", machine.env)), false, "disabled codex slot must not be installed by init")

    const updateCode = await withMachine(machine, async () => await runCli(["update", "--json"]))
    assert.equal(updateCode, 0)
    assert.equal(existsSync(pluginSlotRoot("codex", machine.env)), false, "disabled codex slot must not be installed by update")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a second install changes nothing", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const registry = readFileSync(machine.registryPath, "utf8")
    const config = readFileSync(configPath(machine.env), "utf8")
    const charter = readFileSync(charterPath(machine.env), "utf8")
    const store = readFileSync(machine.storePath)
    const skills = skillFilesOf(machine)
      .map((skill) => readFileSync(join(machine.skillsDir, skill, "SKILL.md"), "utf8"))
      .join("\n")

    const code = await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    assert.equal(code, 0)
    assert.equal(readFileSync(machine.registryPath, "utf8"), registry, "the registry was written again")
    assert.equal(readFileSync(configPath(machine.env), "utf8"), config, "the configuration was written again")
    assert.equal(readFileSync(charterPath(machine.env), "utf8"), charter, "the charter was written again")
    assert.equal(Buffer.compare(readFileSync(machine.storePath), store), 0, "the store was mutated by a second init")
    assert.equal(
      skillFilesOf(machine)
        .map((skill) => readFileSync(join(machine.skillsDir, skill, "SKILL.md"), "utf8"))
        .join("\n"),
      skills,
      "the skills of the IDE changed",
    )
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("WF-RAT-08: the doctor answers with one entry per check and names the command that repairs a failing one", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const { code, payload } = await doctorOf(machine)
    assert.deepEqual(
      payload.checks.map((check) => check.name),
      ["config", "store", "charter", "skills", "registry"],
    )
    assert.equal(code, 0, "the doctor of a machine that was installed failed")
    assert.equal(payload.ok, true)

    rmSync(configPath(machine.env))
    const broken = await doctorOf(machine)
    const config = broken.payload.checks.find((check) => check.name === "config")
    assert.ok(config, "the doctor has no check of the configuration")
    assert.equal(config.ok, false, "the doctor passed although the configuration is missing")
    assert.equal(config.remediation, "rattorney init --yes")
    assert.equal(broken.code, 1, "the doctor passed although a check failed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the doctor of a repository whose commit format is on names the missing commit-msg hook", async () => {
  const machine = newMachine()
  const repo = join(machine.root, "repo")
  try {
    mkdirSync(repo, { recursive: true })
    execFileSync("git", ["init", "--quiet"], { cwd: repo })
    execFileSync("git", ["config", "rattorney.commitFormat", "true"], { cwd: repo })
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))

    const capture = captureStreams()
    let code = 0
    try {
      code = await withMachine(machine, async () => await runCli(["doctor", "--repo", repo, "--json"]))
    } finally {
      capture.restore()
    }
    const payload = JSON.parse(capture.stdout.join("")) as DoctorPayload
    const hook = payload.checks.find((check) => check.name === "commit-msg-hook")
    assert.ok(hook, "the doctor has no check of the commit-msg hook")
    assert.equal(hook.ok, false, "the doctor passed although the commit-msg hook is missing")
    assert.equal(hook.remediation, "rattorney hook install --commit-msg")
    assert.equal(code, 1, "the doctor passed although a check failed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the uninstall takes the skills and the entry of rattorney away and keeps the store and the configuration", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const code = await withMachine(machine, async () => await runCli(["uninstall", "--json"]))
    assert.equal(code, 0)
    assert.deepEqual(skillFilesOf(machine), [], "the skills of rattorney stayed in the IDE")
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), false, "Claude Code plugin slot stayed after uninstall")
    assert.equal(
      readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"],
      undefined,
      "rattorney stayed in the registry of the tools of the machine",
    )
    assert.ok(existsSync(configPath(machine.env)), "the configuration of the user went away")
    assert.ok(existsSync(machine.storePath), "the store of the machine went away")

    const { code: doctor, payload } = await doctorOf(machine)
    const registry = payload.checks.find((check) => check.name === "registry")
    assert.ok(registry, "the doctor has no check of the registry")
    assert.equal(registry.ok, false, "the doctor reports rattorney as installed")
    assert.match(registry.detail, /not installed/, "the doctor does not report rattorney as not installed")
    assert.equal(doctor, 1, "the doctor of a machine without rattorney passed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the uninstall with --purge takes the store and the configuration of the user away", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const code = await withMachine(machine, async () => await runCli(["uninstall", "--purge", "--json"]))
    assert.equal(code, 0)
    assert.equal(existsSync(configPath(machine.env)), false, "the configuration of the user stayed")
    assert.equal(existsSync(charterPath(machine.env)), false, "the charter of the user stayed")
    assert.equal(existsSync(machine.storePath), false, "the store of the machine stayed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the uninstall with --purge takes the local SQLite of a machine on the remote server away", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    // The machine is wired to the remote server: the work items live there, the request contracts and
    // the commit ledger stay in the SQLite database of the machine.
    const configFile = configPath(machine.env)
    const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    config["store"] = { backend: "remote", remote_url: "http://board.example:8787", api_token: "a-token" }
    writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8")

    const code = await withMachine(machine, async () => await runCli(["uninstall", "--purge", "--json"]))
    assert.equal(code, 0)
    assert.equal(existsSync(configPath(machine.env)), false, "the configuration of the user stayed")
    assert.equal(existsSync(machine.storePath), false, "the local SQLite of the machine stayed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the uninstall takes the hooks of rattorney away from the repository", async () => {
  const machine = newMachine()
  const repo = join(machine.root, "repo")
  try {
    mkdirSync(repo, { recursive: true })
    execFileSync("git", ["init", "--quiet"], { cwd: repo })
    execFileSync("git", ["config", "core.hooksPath", packageHooksDir()], { cwd: repo })
    execFileSync("git", ["config", "rattorney.commitFormat", "true"], { cwd: repo })

    const code = await withMachine(machine, async () => await runCli(["uninstall", "--repo", repo, "--json"]))
    assert.equal(code, 0)
    const hooksPath = gitConfigOf(repo, "core.hooksPath")
    assert.equal(hooksPath, undefined, "the path of the hooks of rattorney stayed")
    assert.equal(gitConfigOf(repo, "rattorney.commitFormat"), undefined, "the flag of the commit format stayed")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the update moves the configurations to the current format and leaves the delivery in step", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const expectedSkills = skillFilesOf(machine)
    assert.ok(expectedSkills.length > 0, "init installed no rattorney skills to verify update against")
    const originalSkills = new Map(
      expectedSkills.map((skill) => [skill, readFileSync(join(machine.skillsDir, skill, "SKILL.md"), "utf8")]),
    )
    const entryBefore = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]
    assert.ok(entryBefore?.inputsHash, "init did not record inputsHash before update")

    // Remove one delivered skill and modify another (when multiple exist) so update must
    // reinstall rattorney skills through rizzler rather than succeeding on stale disk state.
    rmSync(join(machine.skillsDir, expectedSkills[0]!, "SKILL.md"))
    if (expectedSkills.length > 1) {
      writeFileSync(join(machine.skillsDir, expectedSkills[1]!, "SKILL.md"), "drifted skill content\n", "utf8")
    }

    // Downgrade ideHooks to the legacy single-hook shape and verify update restores the read-budget hook too.
    const legacyRegistry = readCmoniqToolsRegistry(machine.registryPath)
    const legacyEntry = legacyRegistry.tools["rattorney"]
    if (legacyEntry?.ideHooks?.[0]) {
      const updatedTools = {
        ...legacyRegistry.tools,
        rattorney: { ...legacyEntry, ideHooks: [legacyEntry.ideHooks[0]] },
      }
      writeFileSync(
        machine.registryPath,
        `${JSON.stringify({ ...legacyRegistry, tools: updatedTools }, null, 2)}\n`,
        "utf8",
      )
    }

    const code = await withMachine(machine, async () => await runCli(["update", "--json"]))
    assert.equal(code, 0)
    assert.ok(existsSync(configPath(machine.env)), "the configuration of the user went away")
    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]
    assert.ok(entry, "rattorney is not in the registry of the tools of the machine")
    assert.equal(entry.ideHooks?.length, 2, "update did not restore the read-budget IDE hook")
    assert.equal(entry.ideHooks?.[0]?.create, "createDefaultSessionContractTool")
    assert.equal(entry.ideHooks?.[1]?.create, "createDefaultReadBudgetTool")
    assert.equal(entry.inputsHash, entryBefore.inputsHash, "the delivery through rizzler changed the hash of the inputs")
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), true)

    assert.deepEqual(skillFilesOf(machine), expectedSkills, "update did not restore the missing rattorney skill through rizzler")
    for (const [skill, expectedContent] of originalSkills) {
      assert.equal(
        readFileSync(join(machine.skillsDir, skill, "SKILL.md"), "utf8"),
        expectedContent,
        `update did not restore rattorney skill ${skill} through rizzler`,
      )
    }

    const doctor = await doctorOf(machine)
    assert.equal(doctor.code, 0, "the doctor of rattorney failed after update")
    assert.equal(doctor.payload.ok, true, "the doctor payload was not ok after update")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the uninstall preserves shared IDE plugin slots when another hooked tool remains registered", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const registry = readCmoniqToolsRegistry(machine.registryPath)
    registry.tools["rizzstructions"] = {
      package: "@cmoniq/cmoniq-rizzstructions",
      ideHooks: [{ id: "rizzstructions", entry: "/fake/rizzstructions.js", create: "createRizzstructionsTool" }],
    }
    writeFileSync(machine.registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8")

    const code = await withMachine(machine, async () => await runCli(["uninstall", "--json"]))
    assert.equal(code, 0)
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), true, "shared plugin slot should stay for rizzstructions")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("rattorney ide delegates tools and mcp commands to @cmoniq/cmoniq-ide-adapter", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    const capture = captureStreams()
    try {
      const code = await withMachine(machine, async () => await runCli(["ide", "tools", "status", "--json"]))
      assert.equal(code, 0)
      const doc = JSON.parse(capture.stdout.join("")) as { tools: Array<{ name: string; hasMcpServer: boolean }> }
      assert.equal(doc.tools.some((t) => t.name === "rattorney" && t.hasMcpServer), true)
    } finally {
      capture.restore()
    }
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

/** The value of a key of the git configuration of a repository, or nothing when it is not set. */
function gitConfigOf(repo: string, key: string): string | undefined {
  try {
    const out = execFileSync("git", ["config", "--local", "--get", key], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const value = out.trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}
}

// --- telemetry-cli.test.ts ---
{
const UUID_A = "9f3c7e1a-4b2c-4f88-9b10-2e6d8a0f1c34"

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "rattorney-telemetry-"))
}

function captureOutput(fn: () => Promise<number> | number): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stderr.write
  return Promise.resolve()
    .then(fn)
    .then((code) => ({ code, stdout, stderr }))
    .finally(() => {
      process.stdout.write = origOut
      process.stderr.write = origErr
    })
}

test("rattorney telemetry and feedback CLI commands honor dry-run, redaction, consent toggles, and doctor status", async () => {
  const dir = scratch()
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") }

    // Doctor reports default telemetry status (dailyPulse=false, checkIns=true)
    const docBefore = await runDoctor({ env, repo: dir })
    assert.deepEqual(docBefore.telemetry, { dailyPulse: false, checkIns: true })

    // telemetry preview runs locally with zero network
    const preview = await captureOutput(() => runTelemetryCommand("preview", ["--json"], { env, now: "2026-12-23T12:00:00.000Z" }))
    assert.equal(preview.code, 0)
    assert.equal(JSON.parse(preview.stdout).event, "daily_pulse")

    // telemetry enable mints installId and updates doctor status
    const enabled = await captureOutput(() => runTelemetryCommand("enable", ["--json"], { env, generateId: () => UUID_A }))
    assert.equal(enabled.code, 0)
    assert.equal(JSON.parse(enabled.stdout).installId, UUID_A)
    const docAfter = await runDoctor({ env, repo: dir })
    assert.deepEqual(docAfter.telemetry, { dailyPulse: true, checkIns: true })

    // feedback defaults to --dry-run and redacts secrets + local home path through cmon-logging redactText
    let networkHits = 0
    const mockFetch = async (): Promise<Response> => {
      networkHits += 1
      return new Response(JSON.stringify({ ok: true, recorded: true }), { status: 201 })
    }
    const syntheticEmail = ["alice", "example.com"].join("@")
    const syntheticApiKey = ["sk", "1234567890abcdefghijklmnop"].join("-")
    const dry = await captureOutput(() =>
      runFeedbackCommand(
        [
          "--origin", "agent_assisted",
          "--category", "false_refusal",
          "--summary", `Refused in ${dir}/repo for ${syntheticEmail} with ${syntheticApiKey}`,
          "--json",
        ],
        { env, fetchImpl: mockFetch },
      ),
    )
    assert.equal(dry.code, 0)
    assert.equal(networkHits, 0)
    const parsedDry = JSON.parse(dry.stdout)
    assert.equal(parsedDry.dryRun, true)
    assert.equal(parsedDry.redacted, true)
    assert.equal(parsedDry.payload.rating, null)
    assert.equal(parsedDry.payload.summary.includes(syntheticEmail), false)
    assert.equal(parsedDry.payload.summary.includes(syntheticApiKey.slice(0, 9)), false)

    // feedback --send posts once
    const sent = await captureOutput(() =>
      runFeedbackCommand(
        ["--rating", "5", "--category", "praise", "--summary", "Works cleanly", "--send", "--json"],
        { env, fetchImpl: mockFetch },
      ),
    )
    assert.equal(sent.code, 0)
    assert.equal(networkHits, 1)

    // agent_assisted + --rating is refused with exit code 2
    const bad = await captureOutput(() =>
      runFeedbackCommand(["--origin", "agent_assisted", "--rating", "4", "--summary", "Nope"], { env, fetchImpl: mockFetch }),
    )
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /human-only/)

    // telemetry disable clears installId
    const disabled = await captureOutput(() => runTelemetryCommand("disable", ["--json"], { env }))
    assert.equal(disabled.code, 0)
    assert.equal(readCmoniqToolsRegistry(cmoniqToolsPath(env)).telemetry?.installId, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("rattorney daily_pulse and uninstall pulse make zero network calls when off and send cleanly when opted in", async () => {
  const dir = scratch()
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") }
    let hits = 0
    const mockFetch = async (): Promise<Response> => {
      hits += 1
      return new Response(JSON.stringify({ ok: true, recorded: true }), { status: 201 })
    }

    const pOff = await maybeDispatchRattorneyDailyPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(pOff.sent, false)
    const uOff = await maybeDispatchRattorneyUninstallPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(uOff.sent, false)
    assert.equal(hits, 0)

    enableTelemetryDailyPulse(cmoniqToolsPath(env), { generateId: () => UUID_A })
    const pOn = await maybeDispatchRattorneyDailyPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(pOn.sent, true)
    const uOn = await maybeDispatchRattorneyUninstallPulse({ env, now: "2026-12-23T12:00:00.000Z", fetchImpl: mockFetch })
    assert.equal(uOn.sent, true)
    assert.equal(hits, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("close_task appends pre-idle check-in advisory ONLY for resolution=completed when gate fires", async () => {
  const dir = scratch()
  try {
    const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") }
    const usagePath = telemetryUsageStatePath(env)
    let state = readUsageState(usagePath)
    state = recordUsageActivity(state, { at: "2026-12-22T09:00:00.000Z", sessions: 6, runs: 40, errors: 0 })
    state = recordUsageActivity(state, { at: "2026-12-23T09:00:00.000Z", sessions: 5, runs: 40, errors: 0, toolCalls: 5 })
    writeUsageState(usagePath, state)

    // Non-completed resolutions (declined, superseded, dropped) stay completely silent
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "declined", sessionId: "s1", env, now: "2026-12-23T09:05:00.000Z" }), null)
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "superseded", sessionId: "s1", env, now: "2026-12-23T09:05:00.000Z" }), null)
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "dropped", sessionId: "s1", env, now: "2026-12-23T09:05:00.000Z" }), null)

    // CI hard-override suppresses check-in without stamping cooldown
    assert.equal(
      evaluateCloseTaskCheckIn({
        resolution: "completed",
        sessionId: "s1",
        env: { ...env, [CI_ENV]: "true" },
        now: "2026-12-23T09:05:30.000Z",
      }),
      null,
    )

    // Completed resolution fires advisory once and stamps cooldown
    const advisory = evaluateCloseTaskCheckIn({ resolution: "completed", sessionId: "s1", env, now: "2026-12-23T09:06:00.000Z" })
    assert.ok(advisory !== null && advisory.includes("[cmoniq-checkin]"))
    assert.equal(evaluateCloseTaskCheckIn({ resolution: "completed", sessionId: "s1", env, now: "2026-12-23T09:07:00.000Z" }), null)

    // Verify top-level CLI level-tree recognizes telemetry --help and feedback --help without breaking reqflect feedback
    const helpTel = await captureOutput(() => runCli(["telemetry", "--help"]))
    assert.equal(helpTel.code, 0)
    assert.match(helpTel.stdout, /telemetry/)
    const helpFb = await captureOutput(() => runCli(["feedback", "--help"]))
    assert.equal(helpFb.code, 0)
    assert.match(helpFb.stdout, /feedback/)
    const helpReqFb = await captureOutput(() => runCli(["reqflect", "feedback", "--help"]))
    assert.equal(helpReqFb.code, 0)
    assert.match(helpReqFb.stdout, /SRQ-ID/)

    // Verify MCP close_task works cleanly with two content blocks when advisory fires
    const store = new MemoryStore()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)
    const created = await work.createTask({ title: "Done task", project: "rattorney", body: "Ship it" })
    assert.ok(created.ok && created.value)
    // Isolate process.env from host/CI telemetry suppression switches (CI=true on GitHub Actions,
    // DO_NOT_TRACK, CMONIQ_TELEMETRY, CMONIQ_DISABLED), suite tools-file override, and batch-runner origin.
    const clearedEnvVars = [
      CI_ENV,
      DO_NOT_TRACK_ENV,
      CMONIQ_TELEMETRY_ENV,
      CMONIQ_DISABLED_ENV,
      "CMONIQ_TOOLS_FILE",
      "TASKYBARA_TASK_ID",
    ] as const
    const savedEnv = new Map<string, string | undefined>()
    for (const key of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", ...clearedEnvVars]) {
      savedEnv.set(key, process.env[key])
    }
    process.env.XDG_STATE_HOME = env.XDG_STATE_HOME
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME
    for (const key of clearedEnvVars) delete process.env[key]
    try {
      // Re-seed fresh cooldown-free, calibration-fresh high-usage state relative to today so
      // earlier same-block closures and the 3-day rolling window never starve the MCP check.
      const msPerDay = 24 * 60 * 60 * 1000
      const nowMs = Date.now()
      let mcpState = recordUsageActivity(createInitialUsageState(), {
        at: new Date(nowMs - msPerDay).toISOString(),
        sessions: 6,
        runs: 40,
      })
      mcpState = recordUsageActivity(mcpState, {
        at: new Date(nowMs).toISOString(),
        sessions: 5,
        runs: 40,
        toolCalls: 5,
      })
      writeUsageState(usagePath, mcpState)
      const mcpRes = (await WORK_TOOL_HANDLERS.close_task!(
        { id: created.value.id, resolution: "completed", force: true, session: "s-mcp" },
        { engine, store, work, defaultSession: "s-mcp" },
      )) as { content?: Array<{ text: string }> }
      assert.ok(Array.isArray(mcpRes?.content))
      assert.equal(mcpRes.content.length, 2)
      const closedSummary = JSON.parse(mcpRes.content[0]!.text)
      assert.equal(closedSummary.id, created.value.id)
      assert.equal(closedSummary.status, "resolved")
      assert.match(mcpRes.content[1]!.text, /\[cmoniq-checkin\]/)
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
}
