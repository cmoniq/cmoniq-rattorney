import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { decideLandMode, probeRemote, remoteAnswers } from "../src/land/land-mode.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { MemoryStore } from "../src/store/memory.js"
import { CachedRemoteStore, deriveShortTaskId, extractCommitTaskShortIds, findLandOpenTasks, type LandOpenTaskWarning, RemoteHttpStore, SplitStore, SqliteStore, WorkEngine } from "../src/index.js"
import { captureStreams } from "./cli-capture.js"
import { assertNamesCommand, fixtureEnv, makeFixture, removeFixture } from "./land-way-out-helpers.js"

// --- land-mode.test.ts ---
{
/**
 * Proves SRQ-RAT-161 — the mode of a landing.
 *
 * The cases that name the mode of the landing:
 * the remote answers, the remote does not answer and the cache of rattorney is on, and the
 * remote does not answer and the cache is off.
 */

/** A repository with a remote and a linked worktree that carries a commit. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Build a scratch repository with a remote and a linked worktree. */
function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-land-mode-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "land@test"])
  git(["config", "user.name", "Land Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  writeFileSync(join(worktree, "feature.txt"), "the work\n")
  git(["add", "-A"], worktree)
  git(["commit", "-q", "-m", "the work"], worktree)
  return { root, repo, worktree, remote }
}

/** The commit of the worktree of a fixture. */
function tipOf(fixture: Fixture): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.worktree,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** The ref that marks a landing of a branch. */
function landedRefs(fixture: Fixture): string {
  return execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/landed"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** Break the remote of a fixture - it no longer answers. */
function breakRemote(fixture: Fixture): void {
  execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], {
    cwd: fixture.repo,
    env: gitEnvironment(),
  })
}

/** A SplitStore with local SQLite and a board that does not answer. */
function offlineStore(fixture: Fixture): SplitStore {
  return new SplitStore({
    local: new SqliteStore({ path: join(fixture.root, "local.db") }),
    shared: new CachedRemoteStore({
      remote: new RemoteHttpStore({ url: "http://127.0.0.1:1", token: "t", timeoutMs: 300 }),
      cacheDir: join(fixture.root, "cache"),
      sessionId: "ses_land_mode",
    }),
  })
}

/** Run the command line in the worktree of a fixture. */
async function land(
  fixture: Fixture,
  store: MemoryStore | SplitStore,
  extraArgs: string[] = [],
): Promise<number> {
  const before = process.cwd()
  process.chdir(fixture.worktree)
  try {
    return await runCli(["land", ...extraArgs, "--json"], store)
  } finally {
    process.chdir(before)
  }
}

test("the remote that answers carries the landing", () => {
  const fixture = makeFixture({ after: () => {} })

  assert.equal(remoteAnswers(fixture.repo, "origin", "main"), true)
  assert.equal(probeRemote(fixture.repo, "origin", "main").ok, true)

  const decision = decideLandMode({
    repoRoot: fixture.repo,
    remote: "origin",
    base: "main",
  })
  assert.equal(decision.mode, "online")
  assert.equal(decision.remote, "origin")
  assert.deepEqual(decision.problems, [])
})

test("a remote that does not answer always refuses landing locally", () => {
  const fixture = makeFixture({ after: () => {} })
  breakRemote(fixture)

  assert.equal(remoteAnswers(fixture.repo, "origin", "main"), false)
  const probe = probeRemote(fixture.repo, "origin", "main")
  assert.equal(probe.ok, false)
  assert.notEqual(probe.detail, "")

  const decision = decideLandMode({
    repoRoot: fixture.repo,
    remote: "origin",
    base: "main",
  })
  assert.equal(decision.mode, "online")
  assert.equal(decision.remote, "origin")
  assert.equal(decision.problems.length, 1)
  assert.match(decision.problems[0] ?? "", /does not answer/)
})

test("a base branch without a remote lands on the local base branch", () => {
  const fixture = makeFixture({ after: () => {} })
  execFileSync("git", ["remote", "remove", "origin"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
  })

  const decision = decideLandMode({
    repoRoot: fixture.repo,
    remote: "",
    base: "main",
  })
  assert.equal(decision.mode, "local")
  assert.deepEqual(decision.problems, [])
})

test("the command line publishes in the remote that answers", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  const store = new MemoryStore()
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-online",
    sessionId: "ses-online",
  })

  const code = await land(fixture, store)

  assert.equal(code, 0)
  const published = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.remote,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.equal(published, tip)
})

test("the command line refuses silently landing locally when the remote does not answer", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  breakRemote(fixture)
  const store = offlineStore(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-offline",
    sessionId: "ses-offline",
  })

  const code = await land(fixture, store)

  assert.equal(code, 1)
  const local = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(local, tip)
  assert.equal(landedRefs(fixture), "")
})

test("the retired --local flag is refused loudly by the CLI", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  breakRemote(fixture)
  const store = offlineStore(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-offline",
    sessionId: "ses-offline",
  })

  const code = await land(fixture, store, ["--local"])

  assert.equal(code, 2)
  const local = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(local, tip)
  assert.equal(landedRefs(fixture), "")
})

test("a repository with no configured remote lands on local main and marks refs/landed/", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  execFileSync("git", ["remote", "remove", "origin"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
  })
  const store = offlineStore(fixture)
  await gitRecordApprovedCommit(store, fixture.worktree, {
    sha: tip,
    requestId: "req-no-remote",
    sessionId: "ses-no-remote",
  })

  const code = await land(fixture, store)

  assert.equal(code, 0)
  const local = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.equal(local, tip)
  assert.match(landedRefs(fixture), /refs\/landed\/feature\/x\//)
})

test("the command line refuses the landing when the remote does not answer and no cache is on", async (t) => {
  const fixture = makeFixture(t)
  const tip = tipOf(fixture)
  breakRemote(fixture)
  const store = new MemoryStore()
  await gitRecordApprovedCommit(store, fixture.worktree, { sha: tip })

  const code = await land(fixture, store)

  assert.equal(code, 1)
  const local = execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  assert.notEqual(local, tip)
  assert.equal(landedRefs(fixture), "")
})

test("unreachable remote refuses cleanly before opening SQLite when XDG_STATE_HOME is unwritable", async (t) => {
  const fixture = makeFixture(t)
  breakRemote(fixture)
  const blockingFile = join(fixture.root, "not-a-dir")
  writeFileSync(blockingFile, "block mkdir\n", "utf8")
  const prevState = process.env.XDG_STATE_HOME
  const prevConfig = process.env.XDG_CONFIG_HOME
  const prevBackend = process.env.RATTORNEY_STORE_BACKEND
  const prevSqlite = process.env.RATTORNEY_SQLITE_PATH
  process.env.XDG_STATE_HOME = join(blockingFile, "state")
  process.env.XDG_CONFIG_HOME = join(fixture.root, "empty-config")
  delete process.env.RATTORNEY_STORE_BACKEND
  delete process.env.RATTORNEY_SQLITE_PATH
  t.after(() => {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevConfig
    if (prevBackend === undefined) delete process.env.RATTORNEY_STORE_BACKEND
    else process.env.RATTORNEY_STORE_BACKEND = prevBackend
    if (prevSqlite === undefined) delete process.env.RATTORNEY_SQLITE_PATH
    else process.env.RATTORNEY_SQLITE_PATH = prevSqlite
  })

  const before = process.cwd()
  process.chdir(fixture.worktree)
  let landCode = 0
  let storeCode = 0
  try {
    // Remote probe refuses cleanly before attempting to open ~/.local/state/rattorney/rattorney.db.
    landCode = await runCli(["land", "--dry-run"])
    // Store-dependent commands surface an actionable refusal (exit 1) rather than crashing unhandled.
    storeCode = await runCli(["store", "health"])
  } finally {
    process.chdir(before)
  }
  assert.equal(landCode, 1)
  assert.equal(storeCode, 1)
})
}

// --- land-open-task-warnings.test.ts ---
{
function disableCommitGate(repo: string): void {
  execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: repo, env: fixtureEnv() })
}

function commitWithMessage(cwd: string, filename: string, subject: string): void {
  const env = fixtureEnv()
  writeFileSync(join(cwd, filename), `${filename}\n`)
  execFileSync("git", ["add", filename], { cwd, env })
  execFileSync("git", ["commit", "-q", "-m", subject], { cwd, env })
}

async function runLandInDir(
  cwd: string,
  argv: string[],
  store: MemoryStore,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const before = process.cwd()
  const capture = captureStreams()
  process.chdir(cwd)
  try {
    const code = await runCli(argv, store)
    return { code, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") }
  } finally {
    process.chdir(before)
    capture.restore()
  }
}

test("extractCommitTaskShortIds and findLandOpenTasks deduplicate commit/session matches and ignore closed or released tasks", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const taggedAndClaimed = (
    await engine.createTask({
      title: "Tagged and claimed",
      project: "rattorney",
      verification: [{ check: "unit tests" }, { check: "typecheck" }],
    })
  ).value!
  await engine.claimTask({ taskId: taggedAndClaimed.id, sessionId: "ses_alpha" })
  await engine.updateVerification({
    taskId: taggedAndClaimed.id,
    index: 1,
    status: "passed",
    sessionId: "ses_alpha",
  })

  const releasedTask = (await engine.createTask({ title: "Released task", project: "rattorney" })).value!
  await engine.claimTask({ taskId: releasedTask.id, sessionId: "ses_alpha" })
  await engine.releaseTask({ taskId: releasedTask.id, sessionId: "ses_alpha" })

  const closedTask = (await engine.createTask({ title: "Closed task", project: "rattorney" })).value!
  await engine.closeTask({ taskId: closedTask.id, resolution: "completed" })

  const shortTagged = deriveShortTaskId(taggedAndClaimed.id)
  const shortClosed = deriveShortTaskId(closedTask.id)

  const subjects = [
    `[FIX] <rattorney> (SRQ-RAT-168) {${shortTagged.toUpperCase()}}: first slice`,
    `[FIX] <rattorney> (SRQ-RAT-168) {${shortTagged}} {${shortClosed}}: second slice`,
  ]
  assert.deepEqual(extractCommitTaskShortIds(subjects), [shortTagged, shortClosed])

  const tasks = await engine.listTasks()
  const found = findLandOpenTasks({
    tasks,
    commitSubjects: subjects,
    sessionId: "ses_alpha",
  })
  assert.equal(found.length, 1)
  assert.equal(found[0].shortId, shortTagged)
  assert.equal(found[0].status, "ongoing")
  assert.deepEqual(found[0].matchedBy, ["commit", "session"])
  assert.deepEqual(found[0].verificationSummary, {
    total: 2,
    passed: 1,
    failed: 0,
    skipped: 0,
    pending: 1,
  })
  assert.deepEqual(found[0].wayOut, [
    `rattorney task verify ${shortTagged} --index <n> --status passed`,
    `rattorney task close ${shortTagged}`,
  ])
})

test("rattorney land --finish warns in text output for open commit-tagged and session-claimed tasks after removing the worktree", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  disableCommitGate(fixture.repo)

  const sessionDir = join(fixture.repo, ".worktrees", "ses-land-text")
  mkdirSync(join(fixture.repo, ".worktrees"), { recursive: true })
  execFileSync("git", ["branch", "-m", "session/ses-land-text"], { cwd: fixture.worktree, env })
  execFileSync("git", ["worktree", "move", fixture.worktree, sessionDir], { cwd: fixture.repo, env })

  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const taggedOpen = (
    await engine.createTask({
      title: "Tagged open work",
      project: "rattorney",
      verification: [{ check: "check one" }, { check: "check two" }],
    })
  ).value!
  await engine.updateVerification({ taskId: taggedOpen.id, index: 1, status: "passed" })

  const claimedOngoing = (
    await engine.createTask({
      title: "Session claimed work",
      project: "rattorney",
      verification: [{ check: "only check" }],
    })
  ).value!
  await engine.claimTask({ taskId: claimedOngoing.id, sessionId: "ses-land-text" })
  await engine.updateVerification({
    taskId: claimedOngoing.id,
    index: 1,
    status: "passed",
    sessionId: "ses-land-text",
  })

  const alreadyClosed = (await engine.createTask({ title: "Already closed", project: "rattorney" })).value!
  await engine.closeTask({ taskId: alreadyClosed.id })

  const shortTagged = deriveShortTaskId(taggedOpen.id)
  const shortClaimed = deriveShortTaskId(claimedOngoing.id)
  const shortClosed = deriveShortTaskId(alreadyClosed.id)

  commitWithMessage(
    sessionDir,
    "change.txt",
    `[FIX] <rattorney> {${shortTagged}} {${shortClosed}}: finish work`,
  )

  const run = await runLandInDir(
    sessionDir,
    ["land", "--finish", "--session", "ses-land-text"],
    store,
  )
  assert.equal(run.code, 0, run.stderr)
  assert.equal(existsSync(sessionDir), false, "--finish removed the session worktree")
  assertNamesCommand(run.stdout)
  assert.match(run.stdout, /WARNING: 2 linked or claimed task\(s\) remain open after landing:/)
  assert.match(run.stdout, new RegExp(`${shortTagged} \\[open\\] \\(1/2 checks passed; via commit\\)`))
  assert.match(run.stdout, new RegExp(`${shortClaimed} \\[ongoing\\] \\(1/1 checks passed; via session\\)`))
  assert.match(run.stdout, new RegExp(`rattorney task verify ${shortTagged}`))
  assert.match(run.stdout, new RegExp(`rattorney task close ${shortTagged}`))
  assert.match(run.stdout, new RegExp(`rattorney task close ${shortClaimed}`))
  assert.equal(run.stdout.includes(shortClosed), false, "closed task must not be warned")
})

test("rattorney land --json exposes structured openTasks and returns empty list when all linked tasks are closed", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  disableCommitGate(fixture.repo)

  const sessionDir = join(fixture.repo, ".worktrees", "ses-land-json")
  mkdirSync(join(fixture.repo, ".worktrees"), { recursive: true })
  execFileSync("git", ["branch", "-m", "session/ses-land-json"], { cwd: fixture.worktree, env })
  execFileSync("git", ["worktree", "move", fixture.worktree, sessionDir], { cwd: fixture.repo, env })

  const store = new MemoryStore()
  const engine = new WorkEngine(store)

  const task = (
    await engine.createTask({
      title: "Land JSON task",
      project: "rattorney",
      verification: [{ check: "tests pass" }, { check: "docs updated" }],
    })
  ).value!
  await engine.claimTask({ taskId: task.id, sessionId: "ses-land-json" })
  await engine.updateVerification({
    taskId: task.id,
    index: 1,
    status: "passed",
    sessionId: "ses-land-json",
  })
  const shortId = deriveShortTaskId(task.id)

  commitWithMessage(sessionDir, "one.txt", `[FEAT] <rattorney> {${shortId}}: first commit`)

  // Session ID is inferred from `session/ses-land-json` even without `--session`.
  const firstRun = await runLandInDir(sessionDir, ["land", "--json"], store)
  assert.equal(firstRun.code, 0, firstRun.stderr)
  const firstPayload = JSON.parse(firstRun.stdout) as {
    ok: boolean
    openTasks: LandOpenTaskWarning[]
  }
  assert.equal(firstPayload.ok, true)
  assert.equal(firstPayload.openTasks.length, 1)
  assert.equal(firstPayload.openTasks[0].shortId, shortId)
  assert.equal(firstPayload.openTasks[0].status, "ongoing")
  assert.deepEqual(firstPayload.openTasks[0].matchedBy, ["commit", "session"])
  assert.deepEqual(firstPayload.openTasks[0].verificationSummary, {
    total: 2,
    passed: 1,
    failed: 0,
    skipped: 0,
    pending: 1,
  })
  assert.ok(firstPayload.openTasks[0].wayOut.some((cmd) => cmd.includes(`rattorney task verify ${shortId}`)))
  assert.ok(firstPayload.openTasks[0].wayOut.some((cmd) => cmd.includes(`rattorney task close ${shortId}`)))

  // After verifying and closing the task, a subsequent landing reports no open tasks.
  await engine.updateVerification({
    taskId: task.id,
    index: 2,
    status: "passed",
    sessionId: "ses-land-json",
  })
  await engine.closeTask({ taskId: task.id, sessionId: "ses-land-json" })
  commitWithMessage(sessionDir, "two.txt", `[FEAT] <rattorney> {${shortId}}: follow-up`)

  const secondRun = await runLandInDir(sessionDir, ["land", "--json"], store)
  assert.equal(secondRun.code, 0, secondRun.stderr)
  const secondPayload = JSON.parse(secondRun.stdout) as {
    ok: boolean
    openTasks: LandOpenTaskWarning[]
  }
  assert.equal(secondPayload.ok, true)
  assert.deepEqual(secondPayload.openTasks, [])
})
}
