import test from "node:test"
import assert from "node:assert/strict"
import {
  isMaintenanceRelevantCommit,
  isNonCodeMaintenancePath,
} from "../src/core/maintenance-commits.js"
import {
  buildMaintenanceTaskInput,
  DEFAULT_MAINTENANCE_COOLDOWN_HOURS,
  DEFAULT_MIN_MAINTENANCE_COMMITS,
  evaluateMaintenanceEligibility,
  type MaintenanceFacts,
} from "../src/core/project-maintenance.js"

function facts(fields: Partial<MaintenanceFacts> & { project: string }): MaintenanceFacts {
  return {
    root: "/workspace/demo",
    checkout: true,
    commitsSince: 3,
    openMaintenanceTasks: 0,
    active: false,
    ...fields,
  }
}

test("isNonCodeMaintenancePath ignores docs, changelogs, specs, visual assets, and npm manifests", () => {
  for (const path of [
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "llms.txt",
    "package.json",
    "package-lock.json",
    "docs/quickstart.md",
    "docs/example.json",
    ".specify/system-requirements/demo.md",
    ".reqcoon/projects/demo.json",
    "assets/og-card.png",
    "assets/icon.svg",
    "rizzplay/demo.json",
    "skills/use-demo/SKILL.md",
    "rizzdeck/slices/overview.md",
  ]) {
    assert.equal(isNonCodeMaintenancePath(path), true, `expected non-code path: ${path}`)
  }

  for (const path of [
    "src/index.ts",
    "test/demo.test.ts",
    "scripts/check.mjs",
    "python/src/demo/main.py",
    "bash/redact.sh",
    "tsconfig.json",
    "config/default.json",
    "Dockerfile",
  ]) {
    assert.equal(isNonCodeMaintenancePath(path), false, `expected code/config path: ${path}`)
  }
})

test("isMaintenanceRelevantCommit skips %DOC/%REQ headers and metadata-only commits while keeping code commits", () => {
  assert.equal(
    isMaintenanceRelevantCommit({ subject: "%DOC --- [CHANGE] <demo>: update readme", files: ["src/index.ts"] }),
    false,
  )
  assert.equal(
    isMaintenanceRelevantCommit({ subject: "%REQ --- [CHANGE] <demo>: add SRQ", files: ["src/index.ts"] }),
    false,
  )
  assert.equal(
    isMaintenanceRelevantCommit({ subject: "[MAINTENANCE] <demo>: bump deps", files: ["package.json", "CHANGELOG.md"] }),
    false,
  )
  assert.equal(
    isMaintenanceRelevantCommit({ subject: "[FIX] <demo>: empty commit", files: [] }),
    false,
  )
  assert.equal(
    isMaintenanceRelevantCommit({
      subject: "[FIX] <demo>: fix parser edge case",
      files: ["CHANGELOG.md", "src/parser.ts"],
    }),
    true,
  )
  assert.equal(
    isMaintenanceRelevantCommit({
      subject: "[QUALITY] <demo>: add regression test",
      files: ["test/parser.test.ts"],
    }),
    true,
  )
})

test("evaluateMaintenanceEligibility enforces cooldownHours and minCommits cleanly", () => {
  assert.equal(DEFAULT_MAINTENANCE_COOLDOWN_HOURS, 24)
  assert.equal(DEFAULT_MIN_MAINTENANCE_COMMITS, 1)
  const nowMs = Date.parse("2026-12-23T12:00:00.000Z")

  // Maintained 2 hours ago -> held by default 24h cooldown.
  const inCooldown = evaluateMaintenanceEligibility(
    [facts({ project: "demo", commitsSince: 2, lastPassAt: "2026-12-23T10:00:00.000Z" })],
    { nowMs },
  )
  assert.equal(inCooldown[0].eligible, false)
  assert.equal(inCooldown[0].refusal, "cooldown")
  assert.match(inCooldown[0].reason, /24h cooldown/)
  assert.match(inCooldown[0].reason, /2026-12-24T10:00:00\.000Z/)

  // Maintained 25 hours ago -> cooldown elapsed, eligible.
  const pastCooldown = evaluateMaintenanceEligibility(
    [facts({ project: "demo", commitsSince: 1, lastPassAt: "2026-12-22T11:00:00.000Z" })],
    { nowMs },
  )
  assert.equal(pastCooldown[0].eligible, true)
  assert.equal(pastCooldown[0].refusal, undefined)

  // cooldownHours: 0 disables cooldown immediately.
  const disabledCooldown = evaluateMaintenanceEligibility(
    [facts({ project: "demo", commitsSince: 1, lastPassAt: "2026-12-23T11:59:00.000Z" })],
    { nowMs, cooldownHours: 0 },
  )
  assert.equal(disabledCooldown[0].eligible, true)

  // Never-maintained project is exempt from cooldown.
  const neverMaintained = evaluateMaintenanceEligibility(
    [facts({ project: "demo", commitsSince: 1, lastPassAt: undefined })],
    { nowMs },
  )
  assert.equal(neverMaintained[0].eligible, true)

  // minCommits holds projects below threshold as no-changes (before cooldown).
  const belowMin = evaluateMaintenanceEligibility(
    [facts({ project: "demo", commitsSince: 1, lastPassAt: "2026-12-23T11:00:00.000Z" })],
    { nowMs, minCommits: 2 },
  )
  assert.equal(belowMin[0].eligible, false)
  assert.equal(belowMin[0].refusal, "no-changes")
  assert.match(belowMin[0].reason, /minimum of 2/)
})

test("buildMaintenanceTaskInput explicitly permits closing cleanly with zero commits when no drift is found", () => {
  const input = buildMaintenanceTaskInput({
    project: "demo",
    root: "08_devOps_projects/demo",
    commitsSince: 1,
    commits: ["[FIX] <demo>: handle edge case"],
    model: "minimax-m3.1-flash",
    roomEstimate: 0.05,
  })
  assert.match(input.body, /no real drift/i)
  assert.match(input.body, /skip the Maintain step/i)
  assert.match(input.body, /zero commits/i)
})
