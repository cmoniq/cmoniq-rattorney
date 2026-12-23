import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import {
  MemoryStore,
  auditCharter,
  isReqcoonEnabledInRegistry,
  loadCharter,
  renderCharter,
} from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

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
