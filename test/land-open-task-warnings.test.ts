import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  deriveShortTaskId,
  extractCommitTaskShortIds,
  findLandOpenTasks,
  MemoryStore,
  WorkEngine,
  type LandOpenTaskWarning,
} from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"
import { assertNamesCommand, fixtureEnv, makeFixture, removeFixture } from "./land-way-out-helpers.js"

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
    ["land", "--local", "--finish", "--session", "ses-land-text"],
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
  const firstRun = await runLandInDir(sessionDir, ["land", "--local", "--json"], store)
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

  const secondRun = await runLandInDir(sessionDir, ["land", "--local", "--json"], store)
  assert.equal(secondRun.code, 0, secondRun.stderr)
  const secondPayload = JSON.parse(secondRun.stdout) as {
    ok: boolean
    openTasks: LandOpenTaskWarning[]
  }
  assert.equal(secondPayload.ok, true)
  assert.deepEqual(secondPayload.openTasks, [])
})
