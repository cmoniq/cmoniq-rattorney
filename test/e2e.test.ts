import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CouchDBStore, RequestContractEngine, gitCommitApprove } from "../src/index.js"
import { CouchDbClient } from "../src/store/couchdb-client.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { startCouchdbFixture } from "./couchdb-fixture.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
/**
 * Proves TST-RAT-006 — the system requirements whose proof this suite carries.
 */


const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, "../..")
const CLI_JS = join(PKG_ROOT, "dist", "src", "cli", "main.js")
const HOOKS_DIR = join(PKG_ROOT, "hooks")

function runNodeCli(cwd: string, args: string[], env: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_JS, ...args], {
    cwd,
    env,
    encoding: "utf8",
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env,
    input,
    encoding: "utf8",
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
}

test("E2E invariant: prompt -> reading -> work -> validation -> approval -> real git hooks -> CouchDB conclusion -> pre-push", async (t) => {
  const suffix = `e2e_${process.pid}_${Date.now()}`
  const requestsDb = `rattorney_test_${suffix}_req`
  const approvalsDb = `rattorney_test_${suffix}_app`
  const tasksDb = `rattorney_test_${suffix}_tasks`
  const incidentsDb = `rattorney_test_${suffix}_incidents`
  const memoriesDb = `rattorney_test_${suffix}_memories`
  const workersDb = `rattorney_test_${suffix}_workers`

  const fixture = await startCouchdbFixture()
  if (!fixture) {
    t.skip("docker is not available - the test brings its own CouchDB")
    return
  }

  const store = new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb,
    approvalsDb,
    tasksDb,
    incidentsDb,
    memoriesDb,
    workersDb,
    timeoutMs: 3000,
  })

  try {
    await store.init()
  } catch (err) {
    fixture.stop()
    throw err
  }

  const repo = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-e2e-repo-")))
  t.after(async () => {
    rmSync(repo, { recursive: true, force: true })
    await store.destroyDatabases().catch(() => {})
    fixture.stop()
  })

  // The fixture is a repository of its own: the variables that name a repository are taken
  // out of the environment, because git reads them before the directory it was given - and
  // the environment of a caller (a hook, for instance) names another repository.
  //
  // The CLI of the test reads the throwaway CouchDB of this run, never a store of the
  // machine: without these the CLI would fall back to the database of the workstation and
  // the test would write into it.
  const gitEnv = gitEnvironment()
  // The attorney publishes the state of the session to the rizzstructions service: the test
  // points it at a directory of its own, so that a test never writes into the service of the
  // machine.
  const serviceStateDir = mkdtempSync(join(tmpdir(), "rattorney-e2e-service-"))
  t.after(() => rmSync(serviceStateDir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    ...gitEnv,
    RATTORNEY_COUCHDB_URL: fixture.url,
    RATTORNEY_COUCHDB_USER: fixture.username,
    RATTORNEY_COUCHDB_PASSWORD: fixture.adminPassword,
    RATTORNEY_REQUESTS_DB: requestsDb,
    RATTORNEY_APPROVALS_DB: approvalsDb,
    RATTORNEY_TASKS_DB: tasksDb,
    RATTORNEY_INCIDENTS_DB: incidentsDb,
    RATTORNEY_MEMORIES_DB: memoriesDb,
    RATTORNEY_SESSION_ID: "ses_e2e",
    RIZZSTRUCTIONS_STATE_DIR: serviceStateDir,
  }

  // Initialize a real git repo using the standalone package hooks.
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  writeFileSync(join(repo, "README.md"), "# e2e\n", "utf8")
  execFileSync("git", ["add", "README.md"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env: gitEnv, encoding: "utf8" }).trim()

  // Activate the standalone rattorney hooks and seed baseline HEAD.
  execFileSync("git", ["config", "core.hooksPath", HOOKS_DIR], { cwd: repo, env: gitEnv, stdio: "ignore" })
  assert.equal(runNodeCli(repo, ["commit", "attest", "--sha", baseSha], env).status, 0)

  // 1. Prompt recorded in CouchDB.
  const promptRes = runNodeCli(repo, ["request", "prompt", "--session", "ses_e2e", "--text", "Add feature.ts", "--repo", repo], env)
  assert.equal(promptRes.status, 0, promptRes.stderr)

  // 2. Reading recorded with one task request.
  const readRes = runNodeCli(
    repo,
    [
      "request",
      "reading",
      "--session",
      "ses_e2e",
      "--json",
      JSON.stringify({
        facts: "Repository needs feature.ts",
        requests: [{ "requested-action": "add feature.ts", "expected-result": "feature.ts exports greet()" }],
      }),
    ],
    env,
  )
  assert.equal(readRes.status, 0, readRes.stderr)
  const reqId = (parseMarkedJson(readRes.stdout) as { raisedIds: string[] }).raisedIds[0]
  assert.ok(reqId)

  // 3. Work + evidence-backed validation.
  writeFileSync(join(repo, "feature.ts"), "export const greet = () => 'hello'\n", "utf8")
  execFileSync("git", ["add", "feature.ts"], { cwd: repo, env: gitEnv, stdio: "ignore" })

  const valRes = runNodeCli(
    repo,
    [
      "request",
      "validation",
      "--session",
      "ses_e2e",
      "--request",
      reqId,
      "--verdict",
      "completed",
      "--expected-result",
      "feature.ts exports greet()",
      "--evidence",
      "feature.ts written and verified",
    ],
    env,
  )
  assert.equal(valRes.status, 0, valRes.stderr)

  // 4. Unapproved commit is refused by real pre-commit hook.
  const unapprovedCommit = runGit(repo, ["commit", "-m", "unapproved", "--", "feature.ts"], env)
  assert.notEqual(unapprovedCommit.status, 0)
  assert.match(unapprovedCommit.stderr, /no approval/i)

  // 5. Approve commit linked to reqId + session, then commit via real pre-commit + post-commit hooks.
  const approveRes = runNodeCli(
    repo,
    ["commit", "approve", "--request", reqId, "--session", "ses_e2e", "--", "feature.ts"],
    env,
  )
  assert.equal(approveRes.status, 0, approveRes.stderr)

  const approvedCommit = runGit(repo, ["commit", "-m", "feat: add greet", "--", "feature.ts"], env)
  assert.equal(approvedCommit.status, 0, approvedCommit.stderr)
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env: gitEnv, encoding: "utf8" }).trim()

  // 6. Verify real post-commit recorded ledger AND concluded the request in CouchDB.
  assert.equal(runNodeCli(repo, ["commit", "check-ledger", "--sha", commitSha], env).status, 0)

  const statusRes = runNodeCli(repo, ["request", "status", "--session", "ses_e2e"], env)
  assert.equal(statusRes.status, 0)
  const doc = parseMarkedJson(statusRes.stdout) as { state: string; requests: Array<{ state: string; decision?: { commit?: string; reason?: string } }> }
  assert.equal(doc.state, "accepted")
  assert.equal(doc.requests[0].state, "accepted")
  assert.equal(doc.requests[0].decision?.commit, commitSha)
  assert.equal(doc.requests[0].decision?.reason, "commit")

  // 7. Real pre-push hook accepts the approved commit and refuses an unapproved commit.
  const prePushOk = spawnSync(join(HOOKS_DIR, "pre-push"), ["origin", "https://example.invalid/repo.git"], {
    cwd: repo,
    env,
    input: `refs/heads/main ${commitSha} refs/heads/main ${baseSha}\n`,
    encoding: "utf8",
  })
  assert.equal(prePushOk.status, 0, prePushOk.stderr)
  assert.match(prePushOk.stderr, /\[approved\]/)

  writeFileSync(join(repo, "sneaky.txt"), "unreviewed\n", "utf8")
  execFileSync("git", ["add", "sneaky.txt"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-m", "bypassed"], { cwd: repo, env: gitEnv, stdio: "ignore" })
  const badSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env: gitEnv, encoding: "utf8" }).trim()

  const prePushFail = spawnSync(join(HOOKS_DIR, "pre-push"), ["origin", "https://example.invalid/repo.git"], {
    cwd: repo,
    env,
    input: `refs/heads/main ${badSha} refs/heads/main ${baseSha}\n`,
    encoding: "utf8",
  })
  assert.notEqual(prePushFail.status, 0)
  assert.match(prePushFail.stderr, /\[NOT approved\]/)

  // 8. Parallel write calls: every path is on the record, and the real gate lets the commit through.
  const parallelSession = "ses_e2e_parallel"
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: parallelSession, prompt: "write three files" })
  const parallelReading = await engine.recordReading({
    session: parallelSession,
    requests: [{ "requested-action": "write the files", "expected-result": "the files exist" }],
  })
  const parallelRequest = parallelReading.raisedIds?.[0]
  assert.ok(parallelRequest)

  const parallelPaths = ["parallel-one.ts", "parallel-two.ts", "parallel-three.ts"]
  for (const path of parallelPaths) writeFileSync(join(repo, path), `export const ${path} = 1\n`, "utf8")
  await Promise.all(parallelPaths.map((path) => engine.recordWrittenPaths(parallelSession, [path])))

  const parallelRecords = await store.listMessagesBySession(parallelSession)
  const parallelRecord = parallelRecords[parallelRecords.length - 1]
  assert.deepEqual([...(parallelRecord.paths ?? [])].sort(), [...parallelPaths].sort())

  await engine.recordValidation({
    session: parallelSession,
    requestId: parallelRequest,
    verdict: "completed",
    expectedResult: "the files exist",
    evidence: "the three files are written",
    validatedPaths: parallelPaths,
  })

  // The gate runs against the throwaway database of this test and with the build of this
  // package - the CLI on the PATH of the machine is a release of its own.
  const hookEnv: NodeJS.ProcessEnv = {
    ...gitEnv,
    RATTORNEY_STORE_BACKEND: "couchdb",
    RATTORNEY_COUCHDB_URL: fixture.url,
    RATTORNEY_COUCHDB_USER: fixture.username,
    RATTORNEY_COUCHDB_PASSWORD: fixture.adminPassword,
    RATTORNEY_REQUESTS_DB: requestsDb,
    RATTORNEY_APPROVALS_DB: approvalsDb,
    RATTORNEY_SESSION_ID: parallelSession,
  }
  const gate = spawnSync(process.execPath, [CLI_JS, "hook", "pre-commit"], {
    cwd: repo,
    env: hookEnv,
    encoding: "utf8",
  })
  assert.notEqual(gate.status, 0, "a commit without an approval is refused")

  // The approval covers the paths of the record - all three of them.
  await gitCommitApprove(store, repo, parallelPaths, {
    requestId: parallelRequest,
    sessionId: parallelSession,
  })
  execFileSync("git", ["add", "--", ...parallelPaths], { cwd: repo, env: gitEnv, stdio: "ignore" })
  const allowed = spawnSync(process.execPath, [CLI_JS, "hook", "pre-commit"], {
    cwd: repo,
    env: hookEnv,
    encoding: "utf8",
  })
  assert.equal(allowed.status, 0, allowed.stderr)

  // A path that the approval does not cover is refused.
  await gitCommitApprove(store, repo, parallelPaths.slice(0, 2), {
    requestId: parallelRequest,
    sessionId: parallelSession,
  })
  const refused = spawnSync(process.execPath, [CLI_JS, "hook", "pre-commit"], {
    cwd: repo,
    env: hookEnv,
    encoding: "utf8",
  })
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /not approved/)
})

test("SRQ-RAT-003, SRQ-RAT-150: real CouchDB 3.5.3 excludeChains preserves unchained tasks alongside legacy $not partial indexes", async (t) => {
  const fixture = await startCouchdbFixture()
  if (!fixture) {
    t.skip("docker is not reachable; CouchDB excludeChains test skipped")
    return
  }
  t.after(() => fixture.stop())

  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`
  const tasksDb = `rattorney_excl_tasks_${suffix}`
  // Pre-seed legacy 0.19.0 broken `$not` partial indexes to prove real CouchDB 3.5.3 still returns
  // unchained tasks once the fixed `-v2` `$or` selector runs on an upgraded live database.
  const rawClient = new CouchDbClient({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
  })
  await rawClient.ensureDatabase(tasksDb)
  await rawClient.ensureIndex(tasksDb, "idx-non-audit-status", ["type", "status"], {
    type: "task",
    $not: { chain: "audit-plans" },
  })
  await rawClient.ensureIndex(tasksDb, "idx-non-audit-project", ["type", "project"], {
    type: "task",
    $not: { chain: "audit-plans" },
  })

  const store = new CouchDBStore({
    url: fixture.url,
    username: fixture.username,
    couchdbPassword: fixture.adminPassword,
    requestsDb: `rattorney_excl_req_${suffix}`,
    approvalsDb: `rattorney_excl_app_${suffix}`,
    tasksDb,
    incidentsDb: `rattorney_excl_inc_${suffix}`,
    memoriesDb: `rattorney_excl_mem_${suffix}`,
    workersDb: `rattorney_excl_wrk_${suffix}`,
  })
  await store.init()

  const base = {
    schemaVersion: 1 as const,
    type: "task" as const,
    status: "open" as const,
    body: "",
    project: "demo-workspace",
    blockedBy: [] as string[],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    createdAt: "2026-12-31T00:00:01.000Z",
    updatedAt: "2026-12-31T00:00:01.000Z",
  }
  await store.putTask({ ...base, id: "task:unchained-redmain", title: "Fix pre-existing [abc123def456]", tags: ["red-main", "ci"] })
  await store.putTask({ ...base, id: "task:unchained-release", title: "release demo-tool" })
  await store.putTask({ ...base, id: "task:chained-launch", title: "Launch", chain: "launch" })
  await store.putTask({ ...base, id: "task:chained-audit", title: "Audit", chain: "audit-plans" })

  const defaultListed = await store.listTasks({
    project: "demo-workspace",
    statuses: ["open", "ongoing", "blocked"],
    excludeChains: ["audit-plans"],
  })
  assert.deepEqual(
    defaultListed.map((d) => d.value.id).sort(),
    ["task:chained-launch", "task:unchained-redmain", "task:unchained-release"],
    "real CouchDB must preserve unchained red-main and release tasks when excludeChains=['audit-plans']",
  )

  const taggedListed = await store.listTasks({
    project: "demo-workspace",
    tags: ["red-main"],
    excludeChains: ["audit-plans"],
  })
  assert.deepEqual(
    taggedListed.map((d) => d.value.id),
    ["task:unchained-redmain"],
  )

  const multiExcluded = await store.listTasks({
    project: "demo-workspace",
    excludeChains: ["audit-plans", "launch"],
  })
  assert.deepEqual(
    multiExcluded.map((d) => d.value.id).sort(),
    ["task:unchained-redmain", "task:unchained-release"],
  )
})
