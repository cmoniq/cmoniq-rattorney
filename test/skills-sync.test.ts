import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { isolatedIdeEnv, skillAreaDir } from "@cmoniq/cmoniq-ide-adapter"
import {
  checkRattorneySkills,
  fillRattorneySkills,
  followConfigChange,
  runCli,
  saveConfig,
  loadConfig,
  skillGovernance,
  SkillGovernanceError,
  syncRattorneySkills,
} from "../src/index.js"

/**
 * The standalone delivery of the skills of rattorney.
 *
 * rattorney writes its skills only where the registry of the machine lets it govern them, keeps
 * them in step with the configuration, removes only the skills it wrote itself, and never
 * touches a skill folder that rizzstructions governs. Every test runs in a home of its own.
 *
 * Proves TST-RAT-156 — the system requirements whose proof this suite carries.
 */

interface Machine {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
  readonly claudeSkills: string
  readonly opencodeSkills: string
}

/** A machine of its own: a home, a config folder of rattorney and a registry of the tools. */
function newMachine(registry?: Record<string, unknown>): Machine {
  const root = mkdtempSync(join(tmpdir(), "rattorney-skills-"))
  // Every IDE of the machine lives in the folder of the test, whatever the shell pins: the tests
  // that run the command line copy this env into process.env, over the env of the shell.
  const ideEnv = isolatedIdeEnv(root)
  const env: NodeJS.ProcessEnv = {
    ...ideEnv,
    RATTORNEY_CONFIG_DIR: join(root, "rattorney"),
    CMONIQ_TOOLS_FILE: join(ideEnv.XDG_CONFIG_HOME, "cmoniq", "cmoniq-tools.json"),
  }
  // The folder that Claude Code creates on its first run, and by which it is recognised.
  mkdirSync(join(ideEnv.HOME, ".claude", "plugins"), { recursive: true })
  if (registry !== undefined) {
    mkdirSync(dirname(env.CMONIQ_TOOLS_FILE!), { recursive: true })
    writeFileSync(env.CMONIQ_TOOLS_FILE!, JSON.stringify({ version: 1, tools: registry }), "utf8")
  }
  return {
    root,
    env,
    registryPath: env.CMONIQ_TOOLS_FILE!,
    claudeSkills: skillAreaDir("claude-code", env),
    opencodeSkills: skillAreaDir("opencode", env),
  }
}

function setFeature(machine: Machine, features: Record<string, boolean>): void {
  const cfg = loadConfig(machine.env)
  saveConfig({ ...cfg, features: { ...(cfg.features ?? {}), ...features } }, machine.env)
}

test("the governance of the skills follows the registry, and without a word in it the presence of rizzstructions", () => {
  assert.deepEqual(skillGovernance({ version: 1, tools: {} }), { governedBy: "self", recorded: false })
  assert.deepEqual(skillGovernance({ version: 1, tools: { rizzstructions: {} } }), { governedBy: "rizzstructions", recorded: false })
  assert.deepEqual(
    skillGovernance({ version: 1, tools: { rizzstructions: {}, rattorney: { governedBy: "self" } } }),
    { governedBy: "self", recorded: true },
  )
  assert.deepEqual(skillGovernance({ version: 1, tools: { rattorney: { governedBy: "rizzstructions" } } }), {
    governedBy: "rizzstructions",
    recorded: true,
  })
})

test("a machine whose skills rizzstructions governs gets no skill written", () => {
  const machine = newMachine({ rizzstructions: { playbook: "/somewhere" }, rattorney: { governedBy: "rizzstructions" } })
  try {
    assert.throws(() => syncRattorneySkills({ env: machine.env, ides: ["claude-code"] }), SkillGovernanceError)
    assert.ok(!existsSync(machine.claudeSkills), "the skill folder of Claude Code was touched")
    assert.equal(checkRattorneySkills({ env: machine.env }).checked, false)
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a delivery writes the skills of Codex into the skill area of Codex", () => {
  const machine = newMachine({ rattorney: { governedBy: "self" } })
  try {
    const report = syncRattorneySkills({ env: machine.env, ides: ["codex"] })
    const codexSkills = skillAreaDir("codex", machine.env)
    assert.equal(report.ides[0]?.ide, "codex")
    assert.equal(report.ides[0]?.skillsDir, codexSkills)
    assert.ok(existsSync(join(codexSkills, "use-rattorney", "SKILL.md")))
    assert.ok(
      codexSkills.endsWith(join(".agents", "skills")),
      "Codex reads its skills from ~/.agents/skills",
    )
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a delivery writes the compiled skills and records them in the registry, keeping the other tools", () => {
  const machine = newMachine({ quotapus: { package: "@cmoniq/cmoniq-quotapus" }, rattorney: { ideHooks: [{ entry: "x.js", create: "y" }] } })
  try {
    const report = syncRattorneySkills({ env: machine.env, ides: ["claude-code"] })
    assert.equal(report.ides[0]?.written.length, 8)
    assert.ok(existsSync(join(machine.claudeSkills, "use-rattorney", "SKILL.md")))
    assert.ok(existsSync(join(machine.claudeSkills, "install-rattorney", "SKILL.md")))
    assert.ok(!existsSync(join(machine.claudeSkills, "worktree-and-land")), "worktrees is off by default")

    const registry = readCmoniqToolsRegistry(machine.registryPath)
    const entry = registry.tools["rattorney"]!
    assert.equal(entry.governedBy, "self")
    assert.equal(entry.nativeSkills?.length, 8)
    // Both files the features come from, so that a change in either recompiles the rizzplay.
    assert.deepEqual(entry.configFiles, [
      join(machine.root, "rattorney", "config.json"),
      join(machine.root, "rattorney", "charter.json"),
    ])
    assert.ok(entry.rizzdeck?.endsWith("rizzdeck"))
    assert.deepEqual(entry["ideHooks"], [{ entry: "x.js", create: "y" }], "the hooks of rattorney stay")
    assert.ok(registry.tools["quotapus"], "the other tools stay")

    const again = syncRattorneySkills({ env: machine.env, ides: ["claude-code"] })
    assert.equal(again.ides[0]?.written.length, 0)
    assert.equal(again.ides[0]?.unchanged.length, 8)
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a dry run writes nothing and records nothing", () => {
  const machine = newMachine()
  try {
    const report = syncRattorneySkills({ env: machine.env, ides: ["claude-code"], dryRun: true })
    assert.equal(report.ides[0]?.written.length, 8)
    assert.ok(!existsSync(machine.claudeSkills))
    assert.ok(!existsSync(machine.registryPath))
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a feature turned off takes its skills away, and a skill rattorney did not write stays", () => {
  const machine = newMachine()
  try {
    syncRattorneySkills({ env: machine.env, ides: ["claude-code"] })
    const foreign = join(machine.claudeSkills, "my-own-skill", "SKILL.md")
    mkdirSync(join(machine.claudeSkills, "my-own-skill"), { recursive: true })
    writeFileSync(foreign, "---\nname: my-own-skill\n---\n", "utf8")

    setFeature(machine, { memories: false })
    const report = syncRattorneySkills({ env: machine.env, ides: ["claude-code"] })
    assert.deepEqual(
      report.ides[0]?.removed.map((path) => path.slice(machine.claudeSkills.length + 1)).sort(),
      ["memorize-information/SKILL.md", "remember-information/SKILL.md"],
    )
    assert.ok(!existsSync(join(machine.claudeSkills, "memorize-information")), "the empty folder is removed too")
    assert.ok(existsSync(foreign), "a skill of the user was removed")
    assert.ok(!readFileSync(join(machine.claudeSkills, "use-rattorney", "SKILL.md"), "utf8").includes("memorize-information"))
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a delivery to OpenCode names the tools that Claude Code does not have", () => {
  const machine = newMachine()
  try {
    syncRattorneySkills({ env: machine.env, ides: ["claude-code", "opencode"] })
    const opencode = readFileSync(join(machine.opencodeSkills, "manage-tasks", "SKILL.md"), "utf8")
    const claude = readFileSync(join(machine.claudeSkills, "manage-tasks", "SKILL.md"), "utf8")
    assert.match(opencode, /list_tasks/)
    assert.ok(!claude.includes("list_tasks"))
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("the check finds a missing, an outdated and a stale skill", () => {
  const machine = newMachine()
  try {
    syncRattorneySkills({ env: machine.env, ides: ["claude-code"] })
    assert.equal(checkRattorneySkills({ env: machine.env }).upToDate, true)

    writeFileSync(join(machine.claudeSkills, "manage-tasks", "SKILL.md"), "edited by hand\n", "utf8")
    rmSync(join(machine.claudeSkills, "manage-incidents"), { recursive: true })
    setFeature(machine, { memories: false })

    const report = checkRattorneySkills({ env: machine.env })
    assert.equal(report.upToDate, false)
    assert.deepEqual(report.ides, ["claude-code"], "the check reads the IDEs of the last delivery")
    assert.ok(report.outdated.some((path) => path.includes("manage-tasks")))
    assert.ok(report.outdated.some((path) => path.includes("use-rattorney")), "the index of the skills changed")
    assert.ok(report.missing.some((path) => path.includes("manage-incidents")))
    assert.equal(report.stale.length, 2)
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("a change of the configuration writes the skills again only where rattorney governs them by choice", () => {
  const notChosen = newMachine()
  const chosen = newMachine()
  try {
    assert.equal(followConfigChange({ env: notChosen.env }).kind, "skipped")
    assert.ok(!existsSync(notChosen.claudeSkills))

    syncRattorneySkills({ env: chosen.env, ides: ["claude-code"] })
    setFeature(chosen, { incidents: false })
    const outcome = followConfigChange({ env: chosen.env })
    assert.equal(outcome.kind, "synced")
    assert.ok(!existsSync(join(chosen.claudeSkills, "manage-incidents")))
  } finally {
    rmSync(notChosen.root, { recursive: true, force: true })
    rmSync(chosen.root, { recursive: true, force: true })
  }
})

test("the fill of the tool writes the skill file that is missing", () => {
  const machine = newMachine()
  try {
    syncRattorneySkills({ env: machine.env, ides: ["claude-code"] })
    rmSync(join(machine.claudeSkills, "manage-tasks", "SKILL.md"))

    const report = fillRattorneySkills({ env: machine.env })

    assert.ok(existsSync(join(machine.claudeSkills, "manage-tasks", "SKILL.md")), "the fill wrote the file that was missing")
    assert.ok(report.ides.some((ide) => ide.written.some((path) => path.includes("manage-tasks"))))
  } finally {
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("every command of rattorney fills the skills of the tool", async () => {
  const machine = newMachine()
  const saved = { ...process.env }
  try {
    Object.assign(process.env, machine.env)
    assert.equal(await runCli(["skills", "sync", "--ide", "claude-code"]), 0)
    rmSync(join(machine.claudeSkills, "manage-tasks", "SKILL.md"))

    assert.equal(await runCli(["skills", "render"]), 0)

    assert.ok(existsSync(join(machine.claudeSkills, "manage-tasks", "SKILL.md")), "the command filled the file that was missing")
  } finally {
    for (const key of Object.keys(machine.env)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(machine.root, { recursive: true, force: true })
  }
})

test("rattorney config feature keeps a self-governed delivery in step", async () => {
  const machine = newMachine()
  const saved = { ...process.env }
  try {
    Object.assign(process.env, machine.env)
    assert.equal(await runCli(["skills", "sync", "--ide", "claude-code"]), 0)
    assert.equal(await runCli(["config", "feature", "worktrees", "true"]), 0)
    assert.ok(existsSync(join(machine.claudeSkills, "worktree-and-land", "SKILL.md")))
    assert.equal(await runCli(["skills", "check"]), 0)
    assert.equal(await runCli(["skills", "sync", "--ide", "nothing"]), 1)
  } finally {
    for (const key of Object.keys(machine.env)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(machine.root, { recursive: true, force: true })
  }
})
