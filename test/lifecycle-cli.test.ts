import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { isolatedIdeEnv, pluginSlotRoot } from "@cmoniq/cmoniq-ide-adapter"
import {
  charterPath,
  configPath,
  packageHooksDir,
  rattorneyRizzdeckDir,
  runCli,
} from "../src/index.js"
import { captureStreams } from "./cli-capture.js"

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

test("the install writes the configuration, the store, the charter and the skills of rattorney", async () => {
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
    assert.equal(entry.ideHooks?.[0]?.create, "createDefaultSessionContractTool")
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), true, "Claude Code plugin slot was not installed")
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
    const skills = skillFilesOf(machine)
      .map((skill) => readFileSync(join(machine.skillsDir, skill, "SKILL.md"), "utf8"))
      .join("\n")

    const code = await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    assert.equal(code, 0)
    assert.equal(readFileSync(machine.registryPath, "utf8"), registry, "the registry was written again")
    assert.equal(readFileSync(configPath(machine.env), "utf8"), config, "the configuration was written again")
    assert.equal(readFileSync(charterPath(machine.env), "utf8"), charter, "the charter was written again")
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

test("the doctor answers with one entry per check and names the command that repairs a failing one", async () => {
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

test("the uninstall with --purge takes the local SQLite of a machine on the board away", async () => {
  const machine = newMachine()
  try {
    await withMachine(machine, async () => await runCli(["init", "--yes", "--json"]))
    // The machine is wired to the board: the work items live there, the request contracts and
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
    const code = await withMachine(machine, async () => await runCli(["update", "--json"]))
    assert.equal(code, 0)
    assert.ok(existsSync(configPath(machine.env)), "the configuration of the user went away")
    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]
    assert.ok(entry, "rattorney is not in the registry of the tools of the machine")
    assert.ok(entry.inputsHash, "the delivery through rizzler did not write the hash of the inputs")
    assert.equal(existsSync(pluginSlotRoot("claude-code", machine.env)), true)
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
