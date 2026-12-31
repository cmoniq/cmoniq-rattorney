import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditCharter, charterPath, DEFAULT_CHARTER, initCharter, isReqcoonEnabledInRegistry, loadCharter, MemoryStore, mergeCharter, renderCharter, validateCharter } from "../src/index.js"
import { writeCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { runCliCapture } from "./work-cli-helpers.js"

// --- charter.test.ts ---
{
/**
 * Proves TST-RAT-007, TST-RAT-034, TST-RAT-035 — the system requirements whose proof this suite carries.
 */


test("shipped defaults carry the default charter and pass audit with only intentional habits", () => {
  assert.equal(DEFAULT_CHARTER.name, "Default charter")
  assert.equal(DEFAULT_CHARTER.author, "Cmoniq")
  assert.equal(DEFAULT_CHARTER.license, "MIT")

  const findings = auditCharter(DEFAULT_CHARTER)
  assert.equal(findings.some((f) => f.kind === "unknown-enforcer"), false)
  assert.equal(findings.some((f) => f.kind === "disabled-enforced"), false)
  // Field discipline is intentionally a habit (unenforced prose rule).
  assert.equal(findings.some((f) => f.clauseId === "contract.field-discipline" && f.kind === "habit-only"), true)
})

test("user charter in home overrides only matching clause ids and preserves other defaults", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-charter-"))
  try {
    const env = { RATTORNEY_CONFIG_DIR: tmp }
    const created = initCharter(env)
    assert.equal(created.created, true)
    assert.equal(initCharter(env).created, false)

    writeFileSync(
      charterPath(env),
      JSON.stringify({
        schema_version: 1,
        name: "Alice's charter",
        author: "Alice",
        clauses: [
          {
            id: "contract.validation-with-evidence",
            text: "Always include the exact test command and exit code.",
          },
          {
            id: "custom.no-todo",
            section: "scope",
            title: "No Stray TODOs",
            short: "Never commit new TODO comments.",
            text: "Do not leave unresolved TODO comments in changed files.",
          },
        ],
      }),
      "utf8",
    )

    const effective = loadCharter(env)
    assert.equal(effective.name, "Alice's charter")
    const val = effective.clauses.find((c) => c.id === "contract.validation-with-evidence")
    assert.equal(val?.text, "Always include the exact test command and exit code.")
    assert.equal(val?.enforced_by, "gate.validation")
    assert.equal(val?.source, "user")

    const unchanged = effective.clauses.find((c) => c.id === "commit.approval-gate")
    assert.equal(unchanged?.source, "default")
    assert.equal(unchanged?.author, "Cmoniq")

    const custom = effective.clauses.find((c) => c.id === "custom.no-todo")
    assert.equal(custom?.title, "No Stray TODOs")

    const rendered = renderCharter(effective, { short: true, section: "scope" })
    assert.match(rendered, /Never commit new TODO comments/)
    assert.doesNotMatch(rendered, /approval ledger/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("charter validation rejects duplicate ids, unknown sections, and newer schema versions", () => {
  const bad = validateCharter({
    schema_version: 99,
    clauses: [
      { id: "x", section: "bogus", title: "X", text: "Y" },
      { id: "x", section: "scope", title: "X2", text: "Y2" },
    ],
  })
  assert.ok(bad.errors.length >= 3)
})

test("audit flags unknown enforcers and disabled enforced clauses", () => {
  const merged = mergeCharter(DEFAULT_CHARTER, {
    clauses: [
      {
        id: "commit.approval-gate",
        section: "commit-gate",
        title: "",
        short: "",
        text: "",
        enabled: false,
      },
      {
        id: "custom.broken",
        section: "scope",
        title: "Broken",
        short: "Broken",
        text: "Broken",
        enforced_by: "gate.does-not-exist",
      },
    ],
  })
  const findings = auditCharter(merged)
  assert.ok(findings.some((f) => f.clauseId === "commit.approval-gate" && f.kind === "disabled-enforced"))
  assert.ok(findings.some((f) => f.clauseId === "custom.broken" && f.kind === "unknown-enforcer"))
})
}

// --- charter-reqcoon-registry.test.ts ---
{
/**
 * Proves TST-RAT-174: `contract.requirement-search` is included in the charter in use while
 * `reqcoon` is registered and enabled in the Cmoniq tools registry, and omitted when `reqcoon`
 * is registered and disabled or not registered.
 */

function makeIsolatedEnv(t: test.TestContext): {
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
} {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-rat-174-"))
  const registryPath = join(dir, "cmoniq-tools.json")
  const env: NodeJS.ProcessEnv = {
    RATTORNEY_CONFIG_DIR: join(dir, "rattorney"),
    CMONIQ_TOOLS_FILE: registryPath,
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { env, registryPath }
}

function withProcessEnv(
  t: test.TestContext,
  overrides: Readonly<Record<string, string | undefined>>,
): void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

test("TST-RAT-174: includes contract.requirement-search when reqcoon is registered and enabled", (t) => {
  const { env, registryPath } = makeIsolatedEnv(t)

  // Explicit `enabled: true`.
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } },
  })
  assert.equal(isReqcoonEnabledInRegistry(env), true)
  const explicitCharter = loadCharter(env)
  assert.equal(explicitCharter.clauses.some((c) => c.id === "contract.requirement-search"), true)
  assert.match(renderCharter(explicitCharter), /contract\.requirement-search/)
  assert.equal(
    auditCharter(explicitCharter).some((f) => f.kind === "disabled-enforced" || f.kind === "unknown-enforcer"),
    false,
  )

  // Implicit enabled (`enabled` omitted on a registered tool means enabled).
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon" } },
  })
  assert.equal(isReqcoonEnabledInRegistry(env), true)
  const implicitCharter = loadCharter(env)
  assert.equal(implicitCharter.clauses.some((c) => c.id === "contract.requirement-search"), true)
})

test("TST-RAT-174: omits contract.requirement-search when reqcoon is registered and disabled", (t) => {
  const { env, registryPath } = makeIsolatedEnv(t)

  // Tool-level disabled.
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: false } },
  })
  assert.equal(isReqcoonEnabledInRegistry(env), false)
  const disabledCharter = loadCharter(env)
  assert.equal(disabledCharter.clauses.some((c) => c.id === "contract.requirement-search"), false)
  assert.doesNotMatch(renderCharter(disabledCharter), /contract\.requirement-search/)
  assert.equal(
    auditCharter(disabledCharter).some((f) => f.kind === "disabled-enforced" || f.kind === "unknown-enforcer"),
    false,
  )

  // Global registry disabled (`enabled: false`).
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    enabled: false,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } },
  })
  assert.equal(isReqcoonEnabledInRegistry(env), false)
  const globalOffCharter = loadCharter(env)
  assert.equal(globalOffCharter.clauses.some((c) => c.id === "contract.requirement-search"), false)
})

test("TST-RAT-174: omits contract.requirement-search when reqcoon is not registered", (t) => {
  const { env, registryPath } = makeIsolatedEnv(t)

  // No registry file on disk.
  assert.equal(isReqcoonEnabledInRegistry(env), false)
  assert.equal(loadCharter(env).clauses.some((c) => c.id === "contract.requirement-search"), false)

  // Registry exists, but only another tool is registered.
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { rattorney: { package: "@cmoniq/cmoniq-rattorney", enabled: true } },
  })
  assert.equal(isReqcoonEnabledInRegistry(env), false)
  const withoutReqcoon = loadCharter(env)
  assert.equal(withoutReqcoon.clauses.some((c) => c.id === "contract.requirement-search"), false)
  assert.equal(withoutReqcoon.clauses.some((c) => c.id === "contract.reads-before-reading"), true)
})

test("TST-RAT-174: CLI charter show and render reflect reqcoon registration and enabled state", async (t) => {
  const { env, registryPath } = makeIsolatedEnv(t)
  withProcessEnv(t, {
    RATTORNEY_CONFIG_DIR: env.RATTORNEY_CONFIG_DIR,
    CMONIQ_TOOLS_FILE: registryPath,
  })
  const store = new MemoryStore()

  // Not registered -> omitted from CLI output.
  const absent = await runCliCapture(["charter", "show"], store)
  assert.equal(absent.code, 0, absent.err)
  const absentCharter = JSON.parse(absent.out) as { clauses: Array<{ id: string }> }
  assert.equal(absentCharter.clauses.some((c) => c.id === "contract.requirement-search"), false)

  // Registered and enabled -> included in CLI output.
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: true } },
  })
  const enabled = await runCliCapture(["charter", "show"], store)
  assert.equal(enabled.code, 0, enabled.err)
  const enabledCharter = JSON.parse(enabled.out) as { clauses: Array<{ id: string }> }
  assert.equal(enabledCharter.clauses.some((c) => c.id === "contract.requirement-search"), true)

  // Registered and disabled -> omitted from CLI output.
  writeCmoniqToolsRegistry(registryPath, {
    version: 1,
    tools: { reqcoon: { package: "@cmoniq/cmoniq-reqcoon", enabled: false } },
  })
  const disabled = await runCliCapture(["charter", "render"], store)
  assert.equal(disabled.code, 0, disabled.err)
  assert.doesNotMatch(disabled.out, /contract\.requirement-search/)
})
}
