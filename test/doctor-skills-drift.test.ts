import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { readCmoniqToolsRegistry, upsertCmoniqToolEntry } from "@cmoniq/cmoniq-config"
import { idePluginSlot, isolatedIdeEnv, resolveInterfaceModulePath, skillAreaDir } from "@cmoniq/cmoniq-ide-adapter"
import { rizzplayPath } from "@cmoniq/cmoniq-rizzler"
import { runDoctor } from "../src/lifecycle/doctor.js"
import { runInit } from "../src/lifecycle/init.js"
import { loadRattorneyRizzdeck } from "../src/skills/deck.js"

interface DeliveredMachine {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
  readonly opencodeSkillsDir: string
  readonly cleanup: () => void
}

function makeDeliveredMachine(): DeliveredMachine {
  const root = mkdtempSync(join(tmpdir(), "rattorney-doctor-drift-"))
  const ide = isolatedIdeEnv(root)
  const env: NodeJS.ProcessEnv = {
    ...ide,
    RATTORNEY_CONFIG_DIR: join(root, "rattorney"),
    CMONIQ_TOOLS_FILE: join(ide.XDG_CONFIG_HOME, "cmoniq", "cmoniq-tools.json"),
    RIZZSTRUCTIONS_CONFIG_DIR: join(root, "rizzstructions"),
  }
  mkdirSync(join(ide.XDG_CONFIG_HOME, "opencode", "plugins"), { recursive: true })
  const slot = idePluginSlot("opencode", resolveInterfaceModulePath(), env)
  for (const file of slot.files) {
    mkdirSync(dirname(file.path), { recursive: true })
    writeFileSync(file.path, file.content, "utf8")
  }
  upsertCmoniqToolEntry(env.CMONIQ_TOOLS_FILE!, "rizzstructions", {
    package: "@cmoniq/cmoniq-rizzstructions",
    enabled: true,
  })
  return {
    root,
    env,
    registryPath: env.CMONIQ_TOOLS_FILE!,
    opencodeSkillsDir: skillAreaDir("opencode", env),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("rattorney doctor formats leftOver, rizzplays, and recordedMissing drift in check detail", async () => {
  const m = makeDeliveredMachine()
  try {
    const init = await runInit({ env: m.env, yes: true })
    assert.equal(init.ok, true)

    const clean = await runDoctor({ env: m.env, repo: m.root })
    assert.equal(clean.checks.find((c) => c.name === "skills")?.ok, true)

    // 1. Missing rizzplay drift
    const storedRizzplay = rizzplayPath(m.env, "rattorney", "tools+cli")
    rmSync(storedRizzplay, { force: true })
    const missingRizzplay = await runDoctor({ env: m.env, repo: m.root })
    const rizzplayCheck = missingRizzplay.checks.find((c) => c.name === "skills")
    assert.equal(rizzplayCheck?.ok, false)
    assert.match(rizzplayCheck?.detail ?? "", /rizzplay missing/)
    assert.match(rizzplayCheck?.detail ?? "", /rattorney\.tools-cli\.json/)

    // Restore via init
    await runInit({ env: m.env, yes: true })

    // 2. recordedMissing drift
    const ghostSkill = join(m.root, "gone-ide", "skills", "use-rattorney", "SKILL.md")
    const entry = readCmoniqToolsRegistry(m.registryPath).tools["rattorney"]!
    upsertCmoniqToolEntry(m.registryPath, "rattorney", { ...entry, nativeSkills: [ghostSkill] })
    const recordedMissingDoc = await runDoctor({ env: m.env, repo: m.root })
    const recordedCheck = recordedMissingDoc.checks.find((c) => c.name === "skills")
    assert.equal(recordedCheck?.ok, false)
    assert.match(recordedCheck?.detail ?? "", /recorded, missing/)
    assert.match(recordedCheck?.detail ?? "", /use-rattorney\/SKILL\.md/)

    // init --yes prunes missing recorded nativeSkills so doctor passes again
    await runInit({ env: m.env, yes: true })
    assert.equal((await runDoctor({ env: m.env, repo: m.root })).checks.find((c) => c.name === "skills")?.ok, true)

    // 3. Untracked leftover rizzdeck-generated skill (nativeSkills: [])
    const deck = loadRattorneyRizzdeck()
    const firstSkill = deck.skills[0]!
    const leftOverFile = join(m.opencodeSkillsDir, firstSkill.id, "SKILL.md")
    mkdirSync(dirname(leftOverFile), { recursive: true })
    writeFileSync(
      leftOverFile,
      [
        "---",
        `name: ${JSON.stringify(firstSkill.id)}`,
        'description: "Older Dec 23 generated rizzdeck skill description."',
        'license: "Apache-2.0"',
        "---",
        "",
        `# ${firstSkill.title}`,
        "",
        "Generated content from an earlier release.",
        "",
      ].join("\n"),
      "utf8",
    )

    const leftOverDoc = await runDoctor({ env: m.env, repo: m.root })
    const leftOverCheck = leftOverDoc.checks.find((c) => c.name === "skills")
    assert.equal(leftOverCheck?.ok, false)
    assert.match(leftOverCheck?.detail ?? "", /left over/)
    assert.match(leftOverCheck?.detail ?? "", new RegExp(firstSkill.id))
    assert.equal(leftOverCheck?.remediation, "rattorney init --yes")

    // Regression: rattorney init --yes clears untracked leftover rizzdeck skill so doctor passes cleanly
    await runInit({ env: m.env, yes: true })
    assert.equal(existsSync(leftOverFile), false, "untracked rizzdeck-generated leftover skill should be removed")
    const afterInit = await runDoctor({ env: m.env, repo: m.root })
    assert.equal(afterInit.checks.find((c) => c.name === "skills")?.ok, true)

    // 4. Developer-authored colliding skill is preserved by init and gets non-looping remediation in doctor
    const devText = `---\nname: ${firstSkill.id}\ndescription: Hand-written personal skill.\n---\n\nMy notes.\n`
    mkdirSync(dirname(leftOverFile), { recursive: true })
    writeFileSync(leftOverFile, devText, "utf8")

    await runInit({ env: m.env, yes: true })
    assert.equal(readFileSync(leftOverFile, "utf8"), devText, "developer-authored skill must not be deleted")

    const devDoc = await runDoctor({ env: m.env, repo: m.root })
    const devCheck = devDoc.checks.find((c) => c.name === "skills")
    assert.equal(devCheck?.ok, false)
    assert.match(devCheck?.detail ?? "", /left over/)
    assert.notEqual(devCheck?.remediation, "rattorney init --yes", "doctor must not loop on init --yes for manual leftover skill")
    assert.match(devCheck?.remediation ?? "", new RegExp(firstSkill.id))
  } finally {
    m.cleanup()
  }
})
