import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  activeProjectReasonsOf,
  activeProjectsOf,
  buildMaintenanceTaskInput,
  DEFAULT_MAINTENANCE_COOLDOWN_HOURS,
  DEFAULT_MIN_MAINTENANCE_COMMITS,
  evaluateMaintenanceEligibility,
  lastMaintenancePassAt,
  maintenancePassesOf,
  openMaintenanceTasksOf,
  MAINTENANCE_CHAIN,
  type MaintenanceFacts,
} from "../src/core/project-maintenance.js"
import {
  isMaintenanceRelevantCommit,
  isNonCodeMaintenancePath,
} from "../src/core/maintenance-commits.js"
import type { MessageRecord, RequestEntry } from "../src/core/model.js"
import type { Task, TaskClaim, TaskStatus } from "../src/core/work-model.js"
import { SqliteStore } from "../src/index.js"
import { runCli as runRattorneyCli } from "../src/cli/main.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { captureStreams } from "./cli-capture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, "../..")
const CLI_JS = join(PKG_ROOT, "dist", "src", "cli", "main.js")
const NOW = Date.parse("2026-12-13T12:00:00.000Z")

interface MaintenancePayload {
  mode: "dry-run" | "created"
  workspace: string
  projects: Array<{
    project: string
    root?: string
    eligible: boolean
    refusal?: string
    reason: string
    commitsSince: number
    lastPassAt?: string
    openMaintenanceTasks: number
    active: boolean
  }>
  planned: Array<{ project: string; title: string; chain: string; model: string; roomEstimate: number }>
  created: Array<{ id: string; project: string; chain?: string }>
}

function task(fields: {
  id?: string
  project?: string
  status?: TaskStatus
  chain?: string
  claim?: TaskClaim
  closedAt?: string
}): Task {
  return {
    id: fields.id ?? "task:2026-12-13_demo",
    schemaVersion: 1,
    type: "task",
    title: "a task",
    status: fields.status ?? "open",
    project: fields.project ?? "demo",
    ...(fields.chain ? { chain: fields.chain } : {}),
    ...(fields.claim ? { claim: fields.claim } : {}),
    ...(fields.closedAt ? { closedAt: fields.closedAt } : {}),
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "",
    createdAt: "2026-12-13T10:00:00.000Z",
    updatedAt: "2026-12-13T10:00:00.000Z",
  }
}

function claim(session: string, until: string): TaskClaim {
  return { sessionId: session, attempt: 1, claimedAt: "2026-12-13T10:00:00.000Z", leaseExpiresAt: until }
}

function record(request: Partial<RequestEntry>): MessageRecord {
  return {
    id: "msg:2026-12-13_demo",
    schemaVersion: 1,
    type: "message",
    session: "ses_demo",
    received: "2026-12-13T10:00:00.000Z",
    stamp: "2026-12-13T10-00-00-000Z",
    state: "working",
    prompt: "do the work",
    requests: [{ id: "req:1", state: "open", ...request }],
    updatedAt: "2026-12-13T10:00:00.000Z",
  }
}

function facts(fields: Partial<MaintenanceFacts> & { project: string }): MaintenanceFacts {
  return { root: "/workspace/demo", checkout: true, commitsSince: 3, openMaintenanceTasks: 0, active: false, ...fields }
}

test("activeProjectsOf and activeProjectReasonsOf track live claims and active open requests only", () => {
  // Live claim on open task holds project; expired lease or closed task does not.
  assert.deepEqual([...activeProjectsOf([task({ claim: claim("ses_1", "2026-12-13T12:30:00.000Z") })], [], NOW)], ["demo"])
  assert.equal(activeProjectsOf([task({ claim: claim("ses_1", "2026-12-13T11:30:00.000Z") })], [], NOW).size, 0)
  assert.equal(activeProjectsOf([task({ status: "resolved", claim: claim("ses_1", "2026-12-13T12:30:00.000Z") })], [], NOW).size, 0)

  // Open request linked to open task holds project; decided, unlinked, stale, closed, or past window does not.
  const openTask = task({ id: "task:2026-12-13_demo", project: "demo" })
  assert.deepEqual([...activeProjectsOf([openTask], [record({ reading: { taskId: openTask.id } })], NOW)], ["demo"])
  assert.equal(
    activeProjectsOf([openTask], [record({ reading: { taskId: openTask.id }, decision: { kind: "accepted", at: "2026-12-13T11:00:00.000Z" } })], NOW).size,
    0,
  )
  assert.equal(activeProjectsOf([], [record({})], NOW).size, 0)
  const staleRecord: MessageRecord = { ...record({ reading: { taskId: openTask.id } }), received: "2026-12-13T05:00:00.000Z", updatedAt: "2026-12-13T05:00:00.000Z" }
  assert.equal(activeProjectsOf([openTask], [staleRecord], NOW).size, 0)
  assert.equal(activeProjectsOf([task({ id: openTask.id, status: "resolved" })], [record({ reading: { taskId: openTask.id } })], NOW).size, 0)
  assert.equal(activeProjectsOf([openTask], [record({ reading: { taskId: openTask.id } })], NOW, 60 * 60 * 1000).size, 0)

  // Reasons identify claim vs open request.
  const byClaim = activeProjectReasonsOf([task({ id: openTask.id, claim: claim("ses_1", "2026-12-13T12:30:00.000Z") })], [], NOW)
  assert.equal(byClaim.get("demo"), "claim on task:2026-12-13_demo by ses_1")
  const byRequest = activeProjectReasonsOf([openTask], [record({ reading: { taskId: openTask.id } })], NOW)
  assert.equal(byRequest.get("demo"), "open request req:1 by ses_demo")
})

test("evaluateMaintenanceEligibility enforces refusal precedence, cooldown, minCommits, and deterministic ordering", () => {
  assert.equal(DEFAULT_MAINTENANCE_COOLDOWN_HOURS, 24)
  assert.equal(DEFAULT_MIN_MAINTENANCE_COMMITS, 1)

  const eligible = evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 4 })])
  assert.equal(eligible[0].eligible, true)
  assert.equal(eligible[0].refusal, undefined)

  const neverMaintained = evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 12, lastPassAt: undefined })])
  assert.equal(neverMaintained[0].eligible, true)
  assert.equal(neverMaintained[0].lastPassAt, undefined)

  // Refusals: open-task, no-changes (with/without lastPassAt), active (highest priority), no-root, no-checkout, external-repo.
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", openMaintenanceTasks: 1 })])[0].refusal, "open-task")
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 0, lastPassAt: "2026-12-01T10:00:00.000Z" })])[0].refusal, "no-changes")
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 0, lastPassAt: undefined })])[0].refusal, "no-changes")
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", active: true, openMaintenanceTasks: 2, commitsSince: 0 })])[0].refusal, "active")
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", root: undefined, checkout: false })])[0].refusal, "no-root")
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", checkout: false, commitsSince: 0 })])[0].refusal, "no-checkout")
  const external = evaluateMaintenanceEligibility([facts({ project: "board", checkout: true, externalRepo: true, commitsSince: 0 })])[0]
  assert.equal(external.refusal, "external-repo")
  assert.match(external.reason, /separate git repository/)

  // Cooldown & minCommits rules.
  const nowMs = Date.parse("2026-12-23T12:00:00.000Z")
  const inCooldown = evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 2, lastPassAt: "2026-12-23T10:00:00.000Z" })], { nowMs })[0]
  assert.equal(inCooldown.refusal, "cooldown")
  assert.match(inCooldown.reason, /24h cooldown/)
  assert.match(inCooldown.reason, /2026-12-24T10:00:00\.000Z/)
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 1, lastPassAt: "2026-12-22T11:00:00.000Z" })], { nowMs })[0].eligible, true)
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 1, lastPassAt: "2026-12-23T11:59:00.000Z" })], { nowMs, cooldownHours: 0 })[0].eligible, true)
  assert.equal(evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 1, lastPassAt: undefined })], { nowMs })[0].eligible, true)
  const belowMin = evaluateMaintenanceEligibility([facts({ project: "demo", commitsSince: 1, lastPassAt: "2026-12-23T11:00:00.000Z" })], { nowMs, minCommits: 2 })[0]
  assert.equal(belowMin.refusal, "no-changes")
  assert.match(belowMin.reason, /minimum of 2/)

  // Ordering: eligible first by commit count desc, ties broken by id.
  assert.deepEqual(
    evaluateMaintenanceEligibility([
      facts({ project: "small", commitsSince: 1 }),
      facts({ project: "idle", commitsSince: 0, lastPassAt: "2026-12-01T10:00:00.000Z" }),
      facts({ project: "big", commitsSince: 9 }),
      facts({ project: "medium", commitsSince: 4 }),
    ]).map((v) => v.project),
    ["big", "medium", "small", "idle"],
  )
  assert.deepEqual(
    evaluateMaintenanceEligibility([facts({ project: "beta", commitsSince: 4 }), facts({ project: "alpha", commitsSince: 4 })]).map((v) => v.project),
    ["alpha", "beta"],
  )
})

test("buildMaintenanceTaskInput and pass helpers format task specs, enforce title cap, and inspect maintenance passes", () => {
  const input = buildMaintenanceTaskInput({
    project: "demo",
    root: "08_devOps_projects/demo",
    commitsSince: 2,
    commits: ["[FEAT] <demo>: the first change", "[FIX] <demo>: the second change"],
    model: "minimax-m3.1-flash",
    roomEstimate: 0.05,
  })
  assert.equal(input.project, "demo")
  assert.equal(input.title, "maintenance: demo")
  assert.equal(input.chain, MAINTENANCE_CHAIN)
  assert.equal(input.model, "minimax-m3.1-flash")
  assert.equal(input.roomEstimate, 0.05)
  assert.ok(input.check.includes("demo"))
  assert.ok(input.body.includes("the first change") && input.body.includes("the second change"))
  assert.ok(input.body.includes("commits since the last pass: 2"))
  assert.match(input.body, /no real drift/i)
  assert.match(input.body, /skip the Maintain step/i)
  assert.match(input.body, /zero commits/i)

  const longInput = buildMaintenanceTaskInput({
    project: "a-project-with-a-very-long-name-that-does-not-fit-into-a-title",
    commitsSince: 1,
    model: "minimax-m3.1-flash",
    roomEstimate: 0.05,
  })
  assert.ok(longInput.title.length <= 65)

  const passTasks = [
    task({ id: "task:1", project: "demo", chain: MAINTENANCE_CHAIN, status: "resolved", closedAt: "2026-12-01T10:00:00.000Z" }),
    task({ id: "task:2", project: "demo", chain: MAINTENANCE_CHAIN, status: "resolved", closedAt: "2026-12-05T10:00:00.000Z" }),
    task({ id: "task:3", project: "demo", chain: MAINTENANCE_CHAIN, status: "ongoing" }),
    task({ id: "task:4", project: "demo", chain: "work" }),
    task({ id: "task:5", project: "other", chain: MAINTENANCE_CHAIN }),
  ]
  assert.deepEqual(maintenancePassesOf(passTasks, "demo").map((p) => p.id), ["task:1", "task:2", "task:3"])
  assert.equal(lastMaintenancePassAt(passTasks, "demo"), "2026-12-05T10:00:00.000Z")
  assert.equal(lastMaintenancePassAt([], "demo"), undefined)
  assert.equal(openMaintenanceTasksOf(passTasks, "demo"), 1)
  assert.equal(openMaintenanceTasksOf([], "demo"), 0)
})

test("isNonCodeMaintenancePath and isMaintenanceRelevantCommit filter non-code paths and %DOC/%REQ commits", () => {
  for (const path of [
    "README.md", "CHANGELOG.md", "LICENSE", "llms.txt", "package.json", "package-lock.json",
    "docs/quickstart.md", "docs/example.json", ".specify/system-requirements/demo.md",
    ".reqcoon/projects/demo.json", "assets/og-card.png", "assets/icon.svg",
    "rizzplay/demo.json", "skills/use-demo/SKILL.md", "rizzdeck/slices/overview.md",
  ]) {
    assert.equal(isNonCodeMaintenancePath(path), true, `expected non-code path: ${path}`)
  }
  for (const path of [
    "src/index.ts", "test/demo.test.ts", "scripts/check.mjs", "python/src/demo/main.py",
    "bash/redact.sh", "tsconfig.json", "config/default.json", "Dockerfile",
  ]) {
    assert.equal(isNonCodeMaintenancePath(path), false, `expected code/config path: ${path}`)
  }

  assert.equal(isMaintenanceRelevantCommit({ subject: "%DOC --- [CHANGE] <demo>: update readme", files: ["src/index.ts"] }), false)
  assert.equal(isMaintenanceRelevantCommit({ subject: "%REQ --- [CHANGE] <demo>: add SRQ", files: ["src/index.ts"] }), false)
  assert.equal(isMaintenanceRelevantCommit({ subject: "[MAINTENANCE] <demo>: bump deps", files: ["package.json", "CHANGELOG.md"] }), false)
  assert.equal(isMaintenanceRelevantCommit({ subject: "[FIX] <demo>: empty commit", files: [] }), false)
  assert.equal(isMaintenanceRelevantCommit({ subject: "[FIX] <demo>: fix parser", files: ["CHANGELOG.md", "src/parser.ts"] }), true)
  assert.equal(isMaintenanceRelevantCommit({ subject: "[QUALITY] <demo>: add test", files: ["test/parser.test.ts"] }), true)
})

function makeWorkspace(t: test.TestContext): { workspace: string; demo: string; storePath: string; store: SqliteStore } {
  const base = mkdtempSync(join(tmpdir(), "rattorney-maintenance-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, "workspace")
  const demo = join(workspace, "demo")
  const storePath = join(base, "store.sqlite")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(demo, "src"), { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "demo.json"),
    JSON.stringify({ system: { id: "demo", prefix: "DEM", name: "demo", root: "../../demo" } }, null, 2),
    "utf8",
  )
  const env = { ...gitEnvironment(), GIT_AUTHOR_DATE: "2026-12-01T10:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T10:00:00Z" }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: demo, env })
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: demo, env })
  execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd: demo, env })
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: demo, env })
  writeFileSync(join(demo, "src", "index.ts"), "export const version = 1\n", "utf8")
  execFileSync("git", ["add", "src/index.ts"], { cwd: demo, env })
  execFileSync("git", ["commit", "-q", "-m", "the first change of the demo"], { cwd: demo, env })
  return { workspace, demo, storePath, store: new SqliteStore({ path: storePath }) }
}

async function runMaintenanceCli(
  fixture: { workspace: string; store: SqliteStore },
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  const prevCwd = process.cwd()
  const prevSession = process.env.RATTORNEY_SESSION_ID
  const capture = captureStreams()
  process.chdir(fixture.workspace)
  process.env.RATTORNEY_SESSION_ID = "ses_maintenance_e2e"
  try {
    const status = await runRattorneyCli(args, fixture.store)
    return { status, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") }
  } finally {
    process.chdir(prevCwd)
    if (prevSession === undefined) delete process.env.RATTORNEY_SESSION_ID
    else process.env.RATTORNEY_SESSION_ID = prevSession
    capture.restore()
  }
}

function commitWithDate(demo: string, message: string, dateIso: string, file = "src/index.ts", content?: string): void {
  const env = { ...gitEnvironment(), GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso }
  const target = join(demo, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content ?? `// ${message}\nexport const value = ${JSON.stringify(message)}\n`, "utf8")
  execFileSync("git", ["add", file], { cwd: demo, env })
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: demo, env })
}

test("maintenance CLI plans dry-run, respects active claims, creates idempotently, and enforces post-pass commit/cooldown filters", async (t) => {
  seedBatchFocusCatalog(t)
  const fixture = makeWorkspace(t)

  // 1. Dry-run plans without writing; unknown project and invalid flags fail loudly.
  const dry = await runMaintenanceCli(fixture, ["task", "maintenance"])
  assert.equal(dry.status, 0, dry.stderr)
  const dryPlan = parseMarkedJson(dry.stdout) as MaintenancePayload
  assert.equal(dryPlan.mode, "dry-run")
  assert.equal(dryPlan.projects[0].eligible, true)
  assert.equal(dryPlan.projects[0].commitsSince, 1)
  assert.equal(dryPlan.planned[0].title, "maintenance: demo")
  assert.equal(dryPlan.planned[0].chain, "project-maintenance")
  assert.equal(dryPlan.created.length, 0)
  assert.equal((await fixture.store.listTasks()).length, 0)

  const unknown = await runMaintenanceCli(fixture, ["task", "maintenance", "--project", "unknown"])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stdout + unknown.stderr, /unknown/)
  assert.equal((await runMaintenanceCli(fixture, ["task", "maintenance", "--cooldown-hours", "-1"])).status, 2)
  assert.equal((await runMaintenanceCli(fixture, ["task", "maintenance", "--min-commits", "0"])).status, 2)

  // 2. Claimed work holds the project back; releasing restores eligibility.
  const workTask = await runMaintenanceCli(fixture, ["task", "create", "--project", "demo", "--title", "active work"])
  const workId = (parseMarkedJson(workTask.stdout) as { id: string }).id
  assert.equal((await runMaintenanceCli(fixture, ["task", "claim", workId, "--session", "ses_worker"])).status, 0)
  const held = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance"])).stdout) as MaintenancePayload
  assert.equal(held.projects[0].refusal, "active")
  assert.equal((await runMaintenanceCli(fixture, ["task", "release", workId, "--session", "ses_worker"])).status, 0)

  // 3. --create creates one task and refuses duplicates while open.
  const created = await runMaintenanceCli(fixture, ["task", "maintenance", "--create"])
  assert.equal(created.status, 0, created.stderr)
  const createdPlan = parseMarkedJson(created.stdout) as MaintenancePayload
  assert.equal(createdPlan.mode, "created")
  assert.equal(createdPlan.created.length, 1)
  const taskId = createdPlan.created[0].id
  const dup = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance", "--create"])).stdout) as MaintenancePayload
  assert.equal(dup.projects[0].refusal, "open-task")
  assert.equal(dup.created.length, 0)

  // 4. After closing pass: no-changes -> non-code commits ignored -> real code commit held by cooldown -> eligible with --cooldown-hours 0.
  assert.equal((await runMaintenanceCli(fixture, ["task", "close", taskId, "--resolution", "completed", "--force"])).status, 0)
  const upToDate = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance"])).stdout) as MaintenancePayload
  assert.equal(upToDate.projects[0].refusal, "no-changes")

  const futureDate = new Date(Date.now() + 60_000).toISOString()
  commitWithDate(fixture.demo, "[MAINTENANCE] <demo>: update changelog", futureDate, "CHANGELOG.md", "# Changelog\n")
  commitWithDate(fixture.demo, "[MAINTENANCE] <demo>: bump dep range", futureDate, "package.json", '{"name":"demo","version":"1.0.1"}\n')
  commitWithDate(fixture.demo, "%DOC --- [CHANGE] <demo>: document behavior", futureDate, "src/index.ts")
  const nonCode = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance", "--cooldown-hours", "0"])).stdout) as MaintenancePayload
  assert.equal(nonCode.projects[0].refusal, "no-changes")
  assert.equal(nonCode.projects[0].commitsSince, 0)

  commitWithDate(fixture.demo, "[FIX] <demo>: the second code change", futureDate)
  const inCooldown = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance"])).stdout) as MaintenancePayload
  assert.equal(inCooldown.projects[0].refusal, "cooldown")
  assert.equal(inCooldown.projects[0].commitsSince, 1)

  const belowMin = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance", "--cooldown-hours", "0", "--min-commits", "2"])).stdout) as MaintenancePayload
  assert.equal(belowMin.projects[0].refusal, "no-changes")

  const eligibleAgain = parseMarkedJson((await runMaintenanceCli(fixture, ["task", "maintenance", "--cooldown-hours", "0"])).stdout) as MaintenancePayload
  assert.equal(eligibleAgain.projects[0].eligible, true)
  assert.equal(eligibleAgain.projects[0].commitsSince, 1)
})

test("maintenance CLI skips projects in a separate nested git repository and runs via built CLI binary", async (t) => {
  seedBatchFocusCatalog(t)
  const base = mkdtempSync(join(tmpdir(), "rattorney-maintenance-ext-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = join(base, "workspace")
  const inRepo = join(workspace, "packages", "in-repo")
  const externalRepo = join(workspace, "external", "board-repo")
  const storePath = join(base, "store.sqlite")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(inRepo, "src"), { recursive: true })
  mkdirSync(externalRepo, { recursive: true })
  writeFileSync(join(workspace, ".reqcoon", "projects", "in-repo.json"), JSON.stringify({ system: { id: "in-repo", prefix: "INR", name: "in-repo", root: "../../packages/in-repo" } }, null, 2))
  writeFileSync(join(workspace, ".reqcoon", "projects", "board.json"), JSON.stringify({ system: { id: "board", prefix: "BRD", name: "board", root: "../../external/board-repo" } }, null, 2))

  const env = gitEnvironment()
  for (const [cwd, files, msg] of [
    [workspace, [[".gitignore", "external/\n"], ["packages/in-repo/src/index.ts", "export const inRepo = true\n"]], "initial workspace"],
    [externalRepo, [["README.md", "# external board repo\n"]], "initial board"],
  ] as const) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd, env })
    execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd, env })
    execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd, env })
    execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd, env })
    for (const [rel, content] of files) writeFileSync(join(cwd, rel), content, "utf8")
    execFileSync("git", ["add", "-A"], { cwd, env })
    execFileSync("git", ["commit", "-q", "-m", msg], { cwd, env })
  }

  // Real binary smoke check verifies env-driven SqliteStore wiring + external-repo filtering.
  const res = spawnSync(process.execPath, [CLI_JS, "task", "maintenance", "--create"], {
    cwd: workspace,
    encoding: "utf8",
    env: { ...process.env, RATTORNEY_STORE_BACKEND: "local", RATTORNEY_SQLITE_PATH: storePath, RATTORNEY_SESSION_ID: "ses_maintenance_e2e" },
  })
  assert.equal(res.status, 0, res.stderr)
  const plan = parseMarkedJson(res.stdout ?? "") as MaintenancePayload
  assert.equal(plan.projects.find((p) => p.project === "in-repo")?.eligible, true)
  const boardReport = plan.projects.find((p) => p.project === "board")
  assert.equal(boardReport?.eligible, false)
  assert.equal(boardReport?.refusal, "external-repo")
  assert.equal(boardReport?.commitsSince, 0)
  assert.deepEqual(plan.created.map((c) => c.project), ["in-repo"])
})
