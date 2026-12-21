import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { charterPath, configPath, rattorneyRizzdeckDir, recordRattorneyDeck, registerRattorneyPermissions, runCli } from "../src/index.js"
import { captureStreams } from "./cli-capture.js"

/**
 * The entry of rattorney in the registry of the tools of the machine (SRQ-RAT-156).
 *
 * rizzstructions compiles the skills of a tool it governs from that tool's rizzdeck, and it
 * finds the deck and the configuration of the tool in the registry. The entry of rattorney
 * therefore names them whoever governs the skills, and the record touches nothing else.
 *
 * Every test runs in a machine of its own.
 */

interface Machine {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
}

/** A machine of its own: a home, a config folder of rattorney and a registry of the tools. */
function newMachine(): Machine {
  const root = mkdtempSync(join(tmpdir(), "rattorney-registry-"))
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg"),
    RATTORNEY_CONFIG_DIR: join(root, "rattorney"),
    CMONIQ_TOOLS_FILE: join(root, "xdg", "cmoniq", "cmoniq-tools.json"),
  }
  mkdirSync(join(root, "home"), { recursive: true })
  return { root, env, registryPath: env.CMONIQ_TOOLS_FILE! }
}

/**
 * Write a registry of the tools of the machine.
 *
 * The text is compact on purpose: the registry is written with an indentation, so a file that
 * stays byte for byte the same is a file that was not written.
 */
function writeRegistry(machine: Machine, tools: Record<string, unknown>): void {
  mkdirSync(dirname(machine.registryPath), { recursive: true })
  writeFileSync(machine.registryPath, JSON.stringify({ version: 1, tools }), "utf8")
}

test("the entry of rattorney names the rizzdeck and the config file, whoever governs the skills", () => {
  const machine = newMachine()
  try {
    writeRegistry(machine, {
      rizzstructions: { package: "@cmoniq/cmoniq-rizzstructions" },
      rattorney: {
        governedBy: "rizzstructions",
        nativeSkills: ["/home/dev/.claude/skills/use-rattorney/SKILL.md"],
        ideHooks: [{ entry: "a.js", create: "b" }],
      },
    })
    assert.equal(recordRattorneyDeck(machine.env, machine.registryPath), true)

    const registry = readCmoniqToolsRegistry(machine.registryPath)
    const entry = registry.tools["rattorney"]!
    assert.equal(entry.rizzdeck, rattorneyRizzdeckDir())
    assert.deepEqual(entry.configFiles, [configPath(machine.env), charterPath(machine.env)])
    assert.equal(entry.governedBy, "rizzstructions", "the governor stays")
    assert.deepEqual(entry.nativeSkills, ["/home/dev/.claude/skills/use-rattorney/SKILL.md"], "the skills stay")
    assert.deepEqual(entry.ideHooks, [{ entry: "a.js", create: "b" }], "the hooks stay")
    assert.ok(registry.tools["rizzstructions"], "the other tools stay")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the entry of rattorney names the permissions an agent needs", () => {
  const machine = newMachine()
  try {
    writeRegistry(machine, { rattorney: { governedBy: "rizzstructions" } })

    assert.equal(recordRattorneyDeck(machine.env, machine.registryPath), true)

    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]!
    assert.deepEqual(entry.agentPermissions, [{ kind: "mcp", resource: "rattorney/*", effect: "allow" }])
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the permissions of rattorney are recorded without touching the rest of the entry", () => {
  const machine = newMachine()
  try {
    writeRegistry(machine, { rattorney: { governedBy: "rizzstructions" } })

    assert.equal(registerRattorneyPermissions(machine.env, machine.registryPath), true)

    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]!
    assert.deepEqual(entry.agentPermissions, [{ kind: "mcp", resource: "rattorney/*", effect: "allow" }])
    assert.equal(entry.governedBy, "rizzstructions", "the governor stays")
    assert.equal(entry.rizzdeck, undefined, "the deck of the worktree of a session does not reach the machine")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("an entry that already names the deck and the config file is not written again", () => {
  const machine = newMachine()
  try {
    writeRegistry(machine, {
      rattorney: {
        governedBy: "rizzstructions",
        rizzdeck: rattorneyRizzdeckDir(),
        configFiles: [configPath(machine.env), charterPath(machine.env)],
      },
    })
    assert.equal(recordRattorneyDeck(machine.env, machine.registryPath), true)
    const before = readFileSync(machine.registryPath, "utf8")
    assert.equal(recordRattorneyDeck(machine.env, machine.registryPath), false)
    assert.equal(readFileSync(machine.registryPath, "utf8"), before, "the registry was written again")
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a registry without an entry of rattorney is left alone", () => {
  const machine = newMachine()
  try {
    writeRegistry(machine, { rizzstructions: { package: "@cmoniq/cmoniq-rizzstructions" } })
    const before = readFileSync(machine.registryPath, "utf8")
    assert.equal(recordRattorneyDeck(machine.env, machine.registryPath), false)
    assert.equal(readFileSync(machine.registryPath, "utf8"), before, "the registry was written again")
    assert.equal(
      readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"],
      undefined,
      "rattorney registered itself",
    )
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a registry that cannot be read is no error of the caller", () => {
  const machine = newMachine()
  const capture = captureStreams()
  try {
    mkdirSync(dirname(machine.registryPath), { recursive: true })
    writeFileSync(machine.registryPath, "{ this is no json", "utf8")
    const before = readFileSync(machine.registryPath, "utf8")
    assert.equal(recordRattorneyDeck(machine.env, machine.registryPath), false)
    assert.equal(readFileSync(machine.registryPath, "utf8"), before, "the registry was written again")
  } finally {
    capture.restore()
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a change of the configuration records the deck and the config file", async () => {
  const machine = newMachine()
  const saved = { ...process.env }
  const capture = captureStreams()
  try {
    writeRegistry(machine, { rattorney: { governedBy: "rizzstructions" } })
    Object.assign(process.env, machine.env)
    assert.equal(await runCli(["config", "feature", "worktrees", "true"]), 0)

    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]!
    assert.equal(entry.rizzdeck, rattorneyRizzdeckDir())
    assert.deepEqual(entry.configFiles, [configPath(machine.env), charterPath(machine.env)])
    assert.equal(entry.governedBy, "rizzstructions", "the governor stays")
  } finally {
    capture.restore()
    for (const key of Object.keys(machine.env)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the check and the render record the deck and the config file", async () => {
  const machine = newMachine()
  const saved = { ...process.env }
  const capture = captureStreams()
  try {
    writeRegistry(machine, { rattorney: { governedBy: "rizzstructions" } })
    Object.assign(process.env, machine.env)
    assert.equal(await runCli(["skills", "check"]), 0)

    const entry = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]!
    assert.equal(entry.rizzdeck, rattorneyRizzdeckDir())
    assert.deepEqual(entry.configFiles, [configPath(machine.env), charterPath(machine.env)])

    assert.equal(await runCli(["skills", "render", "--ide", "claude-code"]), 0)
    const rendered = readCmoniqToolsRegistry(machine.registryPath).tools["rattorney"]!
    assert.equal(rendered.rizzdeck, rattorneyRizzdeckDir())
    assert.deepEqual(rendered.configFiles, [configPath(machine.env), charterPath(machine.env)])
  } finally {
    capture.restore()
    for (const key of Object.keys(machine.env)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a registered writer refreshes both surfaces without a native skill install", async () => {
  const machine = newMachine()
  try {
    writeRegistry(machine, { rattorney: { governedBy: "rizzstructions" } })
    recordRattorneyDeck(machine.env)
    const entry = readCmoniqToolsRegistry(machine.registryPath).tools.rattorney!
    const { callPushFunction } = await import("@cmoniq/cmoniq-rizzler")
    assert.ok(entry.pushFunction)
    const report = await callPushFunction(entry.pushFunction, { env: machine.env })
    assert.equal(report.written.length, 2)
    assert.equal((await callPushFunction(entry.pushFunction, { env: machine.env })).compiled, false)
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})
