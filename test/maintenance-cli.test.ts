import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { SqliteStore } from "../src/index.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

seedBatchFocusCatalog()

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, "../..")
const CLI_JS = join(PKG_ROOT, "dist", "src", "cli", "main.js")

/** The plan of the maintenance, as the command prints it. */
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

/**
 * A workspace with one project of its own: a manifest of reqcoon and a checkout of git.
 */
function makeWorkspace(): { workspace: string; demo: string; store: string } {
  const base = mkdtempSync(join(tmpdir(), "rattorney-maintenance-"))
  const workspace = join(base, "workspace")
  const demo = join(workspace, "demo")
  const store = join(base, "store.sqlite")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(demo, { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "demo.json"),
    JSON.stringify({ system: { id: "demo", prefix: "DEM", name: "demo", root: "../../demo" } }, null, 2),
    "utf8",
  )
  const env = gitEnvironment()
  execFileSync("git", ["init", "-b", "main"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd: demo, env, stdio: "ignore" })
  // The fixture commits without the gates of the machine: the test is about the maintenance.
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: demo, env, stdio: "ignore" })
  mkdirSync(join(demo, "src"), { recursive: true })
  writeFileSync(join(demo, "src", "index.ts"), "export const version = 1\n", "utf8")
  execFileSync("git", ["add", "src/index.ts"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "the first change of the demo"], { cwd: demo, env, stdio: "ignore" })
  return { workspace, demo, store }
}

/** Run the built command line in the workspace of the test. */
function runCli(
  fixture: { workspace: string; store: string },
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_JS, ...args], {
    cwd: fixture.workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      RATTORNEY_STORE_BACKEND: "local",
      RATTORNEY_SQLITE_PATH: fixture.store,
      RATTORNEY_SESSION_ID: "ses_maintenance_e2e",
    },
  })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

/** The plan of the maintenance, as the command prints it. */
function readPlan(stdout: string): MaintenancePayload {
  return parseMarkedJson(stdout) as MaintenancePayload
}

/** Commit a code change in the checkout of the project. */
function commit(demo: string, message: string, file = "src/index.ts", content?: string): void {
  const env = gitEnvironment()
  const target = join(demo, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content ?? `// ${message}\nexport const value = ${JSON.stringify(message)}\n`, "utf8")
  execFileSync("git", ["add", file], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", message], { cwd: demo, env, stdio: "ignore" })
}

/**
 * Wait for the clock to pass the second of the pass.
 *
 * Git names the moment of a commit with the second, so a commit of the same second as the
 * pass cannot be told from a commit that came before it. The test waits for a later second,
 * so that the change it commits is unambiguously newer than the pass.
 */
async function waitForNextSecond(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1100))
}

/** The tasks of the store of the test. */
async function tasksOf(store: string): Promise<Array<{ id: string; project: string; chain?: string; status: string }>> {
  const store2 = new SqliteStore({ path: store })
  const tasks = await store2.listTasks()
  return tasks.map((doc) => ({
    id: doc.value.id,
    project: doc.value.project,
    ...(doc.value.chain ? { chain: doc.value.chain } : {}),
    status: doc.value.status,
  }))
}

test("the maintenance command plans the maintenance of an idle project and creates nothing", async (t) => {
  const fixture = makeWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))

  const res = runCli(fixture, ["task", "maintenance"])
  assert.equal(res.status, 0, res.stderr)
  const plan = readPlan(res.stdout)
  assert.equal(plan.mode, "dry-run")
  assert.equal(plan.projects.length, 1)
  const project = plan.projects[0]
  assert.equal(project.project, "demo")
  assert.equal(project.eligible, true)
  assert.equal(project.refusal, undefined)
  assert.equal(project.commitsSince, 1)
  assert.equal(project.openMaintenanceTasks, 0)
  assert.equal(plan.planned.length, 1)
  assert.equal(plan.planned[0].title, "maintenance: demo")
  assert.equal(plan.planned[0].chain, "project-maintenance")
  assert.equal(plan.planned[0].model, "minimax-m3.1-flash")
  assert.equal(plan.created.length, 0)

  // The dry run writes nothing: the store holds no task.
  assert.deepEqual(await tasksOf(fixture.store), [])
})

test("the maintenance command holds a project that a session works on", async (t) => {
  const fixture = makeWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))

  const created = runCli(fixture, ["task", "create", "--project", "demo", "--title", "the work of a session"])
  assert.equal(created.status, 0, created.stderr)
  const task = readPlan(created.stdout) as unknown as { id: string }
  const claimed = runCli(fixture, ["task", "claim", task.id, "--session", "ses_worker"])
  assert.equal(claimed.status, 0, claimed.stderr)

  const res = runCli(fixture, ["task", "maintenance"])
  assert.equal(res.status, 0, res.stderr)
  const plan = readPlan(res.stdout)
  assert.equal(plan.projects[0].eligible, false)
  assert.equal(plan.projects[0].refusal, "active")
  assert.equal(plan.planned.length, 0)
})

test("the maintenance command creates the task once and creates none while it is open", async (t) => {
  const fixture = makeWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))

  const created = runCli(fixture, ["task", "maintenance", "--create"])
  assert.equal(created.status, 0, created.stderr)
  const plan = readPlan(created.stdout)
  assert.equal(plan.mode, "created")
  assert.equal(plan.created.length, 1)
  assert.equal(plan.created[0].chain, "project-maintenance")

  const tasks = await tasksOf(fixture.store)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].chain, "project-maintenance")
  assert.equal(tasks[0].status, "open")

  // The second run finds the open maintenance task and creates no second one.
  const again = runCli(fixture, ["task", "maintenance", "--create"])
  assert.equal(again.status, 0, again.stderr)
  const second = readPlan(again.stdout)
  assert.equal(second.projects[0].eligible, false)
  assert.equal(second.projects[0].refusal, "open-task")
  assert.equal(second.created.length, 0)
  assert.equal((await tasksOf(fixture.store)).length, 1)
})

test("the maintenance command plans the pass again after a change and holds the project after it", async (t) => {
  const fixture = makeWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))

  const created = runCli(fixture, ["task", "maintenance", "--create"])
  assert.equal(created.status, 0, created.stderr)
  const plan = readPlan(created.stdout)
  const taskId = plan.created[0].id

  // The pass ends: the project has not changed since it, so there is nothing to do.
  const closed = runCli(fixture, ["task", "close", taskId, "--resolution", "completed", "--force"])
  assert.equal(closed.status, 0, closed.stderr)

  const upToDate = readPlan(runCli(fixture, ["task", "maintenance"]).stdout)
  assert.equal(upToDate.projects[0].eligible, false)
  assert.equal(upToDate.projects[0].refusal, "no-changes")

  // A non-code commit (changelog, package.json, or %DOC) does not qualify for a new pass.
  await waitForNextSecond()
  commit(fixture.demo, "[MAINTENANCE] <demo>: update changelog", "CHANGELOG.md", "# Changelog\n")
  commit(fixture.demo, "[MAINTENANCE] <demo>: bump dep range", "package.json", '{"name":"demo","version":"1.0.1"}\n')
  commit(fixture.demo, "%DOC --- [CHANGE] <demo>: document behavior", "src/index.ts")
  const nonCode = readPlan(runCli(fixture, ["task", "maintenance", "--cooldown-hours", "0"]).stdout)
  assert.equal(nonCode.projects[0].eligible, false)
  assert.equal(nonCode.projects[0].refusal, "no-changes")
  assert.equal(nonCode.projects[0].commitsSince, 0)

  // A real code change counts, is held by the default 24h cooldown, and qualifies with --cooldown-hours 0.
  commit(fixture.demo, "[FIX] <demo>: the second code change")
  const inCooldown = readPlan(runCli(fixture, ["task", "maintenance"]).stdout)
  assert.equal(inCooldown.projects[0].eligible, false)
  assert.equal(inCooldown.projects[0].refusal, "cooldown")
  assert.equal(inCooldown.projects[0].commitsSince, 1)

  const belowMin = readPlan(
    runCli(fixture, ["task", "maintenance", "--cooldown-hours", "0", "--min-commits", "2"]).stdout,
  )
  assert.equal(belowMin.projects[0].eligible, false)
  assert.equal(belowMin.projects[0].refusal, "no-changes")

  const changed = readPlan(runCli(fixture, ["task", "maintenance", "--cooldown-hours", "0"]).stdout)
  assert.equal(changed.projects[0].eligible, true)
  assert.equal(changed.projects[0].commitsSince, 1)

  // Invalid policy flags are refused with exit code 2.
  assert.equal(runCli(fixture, ["task", "maintenance", "--cooldown-hours", "-1"]).status, 2)
  assert.equal(runCli(fixture, ["task", "maintenance", "--min-commits", "0"]).status, 2)
})

test("the maintenance command holds a project that the reader names", async (t) => {
  const fixture = makeWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))

  const res = runCli(fixture, ["task", "maintenance", "--project", "unknown"])
  assert.equal(res.status, 1)
  assert.match(res.stdout + res.stderr, /unknown/)
})

test("the maintenance command skips projects in a separate nested git repository", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "rattorney-maintenance-ext-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const workspace = join(base, "workspace")
  const inRepo = join(workspace, "packages", "in-repo")
  const externalRepo = join(workspace, "external", "board-repo")
  const store = join(base, "store.sqlite")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(inRepo, { recursive: true })
  mkdirSync(externalRepo, { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "in-repo.json"),
    JSON.stringify({ system: { id: "in-repo", prefix: "INR", name: "in-repo", root: "../../packages/in-repo" } }, null, 2),
    "utf8",
  )
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "board.json"),
    JSON.stringify({ system: { id: "board", prefix: "BRD", name: "board", root: "../../external/board-repo" } }, null, 2),
    "utf8",
  )

  const env = gitEnvironment()
  // Initialize workspace as a git repository tracking packages/in-repo and ignoring external/.
  execFileSync("git", ["init", "-b", "main"], { cwd: workspace, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: workspace, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd: workspace, env, stdio: "ignore" })
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: workspace, env, stdio: "ignore" })
  writeFileSync(join(workspace, ".gitignore"), "external/\n", "utf8")
  mkdirSync(join(inRepo, "src"), { recursive: true })
  writeFileSync(join(inRepo, "src", "index.ts"), "export const inRepo = true\n", "utf8")
  execFileSync("git", ["add", ".gitignore", ".reqcoon", "packages/in-repo/src/index.ts"], { cwd: workspace, env, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "initial workspace commit"], { cwd: workspace, env, stdio: "ignore" })

  // Initialize nested external git repository with its own history.
  execFileSync("git", ["init", "-b", "main"], { cwd: externalRepo, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: externalRepo, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd: externalRepo, env, stdio: "ignore" })
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: externalRepo, env, stdio: "ignore" })
  writeFileSync(join(externalRepo, "README.md"), "# external board repo\n", "utf8")
  execFileSync("git", ["add", "README.md"], { cwd: externalRepo, env, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "initial board commit"], { cwd: externalRepo, env, stdio: "ignore" })

  const res = runCli({ workspace, store }, ["task", "maintenance", "--create"])
  assert.equal(res.status, 0, res.stderr)
  const plan = readPlan(res.stdout)
  const inRepoReport = plan.projects.find((p) => p.project === "in-repo")
  const boardReport = plan.projects.find((p) => p.project === "board")
  assert.equal(inRepoReport?.eligible, true)
  assert.equal(boardReport?.eligible, false)
  assert.equal(boardReport?.refusal, "external-repo")
  assert.equal(boardReport?.commitsSince, 0)
  assert.deepEqual(
    plan.created.map((task) => task.project),
    ["in-repo"],
  )
  assert.deepEqual(
    (await tasksOf(store)).map((task) => task.project),
    ["in-repo"],
  )
})
