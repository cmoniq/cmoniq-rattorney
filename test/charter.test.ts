import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SIMONS_CHARTER,
  auditCharter,
  charterPath,
  initCharter,
  loadCharter,
  mergeCharter,
  renderCharter,
  validateCharter,
} from "../src/index.js"
/**
 * Proves TST-RAT-007, TST-RAT-034, TST-RAT-035 — the system requirements whose proof this suite carries.
 */


test("shipped defaults carry the default charter and pass audit with only intentional habits", () => {
  assert.equal(SIMONS_CHARTER.name, "Default charter")
  assert.equal(SIMONS_CHARTER.author, "Simon")
  assert.equal(SIMONS_CHARTER.license, "MIT")

  const findings = auditCharter(SIMONS_CHARTER)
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
    assert.equal(unchanged?.author, "Simon")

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
  const merged = mergeCharter(SIMONS_CHARTER, {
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
