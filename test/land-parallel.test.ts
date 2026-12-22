import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { gitCommonDir } from "../src/hooks/git-checkout.js"
import { landBranch } from "../src/land/land-branch.js"
import { LAND_LOCK_FILE, acquireLandLock } from "../src/land/land-lock.js"

/**
 * Proves repo-wide parallel-landing serialization via `<git-common-dir>/rattorney-land.lock`
 * (SRQ-RAT-161, SRQ-RAT-163, SRQ-RAT-168):
 * - Two worktrees landing concurrently serialize cleanly (linear history, primary synced,
 *   post-land after-hooks execute strictly sequentially without interleaving).
 * - A concurrent conflicting worktree aborts its rebase cleanly, keeps its backup ref, and
 *   releases the landing lock immediately.
 * - A dead-PID stale lock is reclaimed automatically.
 * - Lock wait timeout refuses loudly naming the holding PID and way-out commands.
 */

interface ParallelFixture {
  readonly root: string
  readonly repo: string
  readonly remote: string
  readonly wt1: string
  readonly wt2: string
}

function makeParallelFixture(t: { after: (fn: () => void) => void }): ParallelFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-land-parallel-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const wt1 = join(root, "wt1")
  const wt2 = join(root, "wt2")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "parallel@test"])
  git(["config", "user.name", "Parallel Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  git(["worktree", "add", "-q", "-b", "session/wt-1", wt1])
  git(["worktree", "add", "-q", "-b", "session/wt-2", wt2])
  return { root, repo, remote, wt1, wt2 }
}

function commitFile(cwd: string, file: string, content: string, message: string): string {
  const env = gitEnvironment()
  writeFileSync(join(cwd, file), content)
  execFileSync("git", ["add", file], { cwd, env })
  execFileSync("git", ["commit", "-q", "-m", message], { cwd, env })
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, env, encoding: "utf8" }).trim()
}

test("two concurrent worktrees serialize through rattorney-land.lock with linear history and non-interleaved after-hooks", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "one.txt", "from wt1\n", "work one")
  commitFile(fx.wt2, "two.txt", "from wt2\n", "work two")

  const hookLog = join(fx.root, "after-hooks.log")
  const hookScript = join(fx.root, "after-hook.mjs")
  writeFileSync(
    hookScript,
    [
      "import { appendFileSync } from 'node:fs'",
      `appendFileSync(${JSON.stringify(hookLog)}, 'start\\n')`,
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)",
      `appendFileSync(${JSON.stringify(hookLog)}, 'end\\n')`,
    ].join("\n"),
    "utf8",
  )
  const afterCommand = `node ${JSON.stringify(hookScript)}`

  const waitNotices: string[] = []
  // Hold the lock briefly so wt1 starts first while wt2 queues behind it, then release.
  const gate = await acquireLandLock({ repoRoot: fx.repo, branch: "session/gate", base: "main" })
  assert.equal(gate.ok, true)

  const land1 = landBranch({
    repoRoot: fx.wt1,
    primaryRoot: fx.repo,
    worktreePath: fx.wt1,
    branch: "session/wt-1",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    hooks: { before: [], after: [afterCommand], source: ".rattorney/land.json" },
    onLockWait: (msg) => waitNotices.push(msg),
    stamp: "2026-12-22T12-00-01-000Z",
  })

  // Give land1 a tick to queue on the lock, then launch land2 and release the gate.
  await new Promise((r) => setTimeout(r, 40))
  const land2 = landBranch({
    repoRoot: fx.wt2,
    primaryRoot: fx.repo,
    worktreePath: fx.wt2,
    branch: "session/wt-2",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    hooks: { before: [], after: [afterCommand], source: ".rattorney/land.json" },
    onLockWait: (msg) => waitNotices.push(msg),
    stamp: "2026-12-22T12-00-02-000Z",
  })
  await new Promise((r) => setTimeout(r, 40))
  if (gate.ok) gate.release()

  const [res1, res2] = await Promise.all([land1, land2])
  assert.equal(res1.ok, true, res1.problems.join("\n"))
  assert.equal(res2.ok, true, res2.problems.join("\n"))
  assert.equal(res1.primarySynced, true)
  assert.equal(res2.primarySynced, true)
  assert.equal(res1.afterRuns.every((r) => r.ok), true, JSON.stringify(res1.afterRuns))
  assert.equal(res2.afterRuns.every((r) => r.ok), true, JSON.stringify(res2.afterRuns))
  assert.ok(waitNotices.length >= 1, "contending landing emitted a waiting notice")

  // Both commits landed linearly on origin/main AND primary main matches origin/main.
  const env = gitEnvironment()
  const remoteTip = execFileSync("git", ["rev-parse", "main"], { cwd: fx.remote, env, encoding: "utf8" }).trim()
  const primaryTip = execFileSync("git", ["rev-parse", "main"], { cwd: fx.repo, env, encoding: "utf8" }).trim()
  assert.equal(primaryTip, remoteTip, "primary main stays in lockstep with origin/main")

  const subjects = execFileSync("git", ["log", "--format=%s", "main"], { cwd: fx.remote, env, encoding: "utf8" })
    .trim()
    .split("\n")
  assert.equal(subjects.length, 3, `expected 3 linear commits, got: ${subjects.join(", ")}`)
  assert.ok(subjects.includes("work one") && subjects.includes("work two"))
  assert.equal(existsSync(join(fx.repo, "one.txt")), true)
  assert.equal(existsSync(join(fx.repo, "two.txt")), true)

  // After-hooks never interleaved: strictly start -> end -> start -> end.
  const events = readFileSync(hookLog, "utf8").trim().split("\n")
  assert.deepEqual(events, ["start", "end", "start", "end"])

  // Lock file is cleanly released.
  assert.equal(existsSync(join(gitCommonDir(fx.repo), LAND_LOCK_FILE)), false)
})

test("a parallel conflicting worktree aborts cleanly, keeps its backup ref, and releases the lock immediately", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "README.md", "wt1 wins\n", "wt1 edit")
  commitFile(fx.wt2, "README.md", "wt2 conflicts\n", "wt2 edit")

  const [res1, res2] = await Promise.all([
    landBranch({
      repoRoot: fx.wt1,
      primaryRoot: fx.repo,
      worktreePath: fx.wt1,
      branch: "session/wt-1",
      base: "main",
      remote: "origin",
      dryRun: false,
      keepWorktree: false,
      isPrimaryCheckout: false,
      commitFormatEnabled: false,
      commitGateEnabled: false,
      documentationWarningEnabled: false,
      checkCommitFormat: () => [],
      checkLedger: () => [],
      stamp: "2026-12-22T12-01-01-000Z",
    }),
    landBranch({
      repoRoot: fx.wt2,
      primaryRoot: fx.repo,
      worktreePath: fx.wt2,
      branch: "session/wt-2",
      base: "main",
      remote: "origin",
      dryRun: false,
      keepWorktree: false,
      isPrimaryCheckout: false,
      commitFormatEnabled: false,
      commitGateEnabled: false,
      documentationWarningEnabled: false,
      checkCommitFormat: () => [],
      checkLedger: () => [],
      stamp: "2026-12-22T12-01-02-000Z",
    }),
  ])

  const winner = res1.ok ? res1 : res2
  const loser = res1.ok ? res2 : res1
  assert.equal(winner.ok, true)
  assert.equal(loser.ok, false)
  assert.equal(loser.conflict, true)
  assert.match(loser.problems.join("\n"), /git rebase origin\/main/)
  assert.equal(existsSync(join(gitCommonDir(fx.repo), LAND_LOCK_FILE)), false, "lock released after conflict")
})

test("stale dead-PID landing lock is reclaimed automatically", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "stale.txt", "after stale lock\n", "stale recovery")
  const lockPath = join(gitCommonDir(fx.repo), LAND_LOCK_FILE)
  // PID 999999 is not a live process; same host triggers immediate stale reclamation.
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, hostname: hostname(), branch: "session/dead", base: "main", at: new Date().toISOString() }),
    "utf8",
  )

  const res = await landBranch({
    repoRoot: fx.wt1,
    primaryRoot: fx.repo,
    worktreePath: fx.wt1,
    branch: "session/wt-1",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-12-22T12-02-00-000Z",
  })

  assert.equal(res.ok, true, res.problems.join("\n"))
  assert.equal(existsSync(lockPath), false)
})

test("lock wait timeout refuses loudly naming the holding PID, branch, and way-out commands (SRQ-RAT-168)", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "blocked.txt", "blocked\n", "blocked work")
  const held = await acquireLandLock({ repoRoot: fx.repo, branch: "session/holder", base: "main" })
  assert.equal(held.ok, true)
  t.after(() => {
    if (held.ok) held.release()
  })

  const res = await landBranch({
    repoRoot: fx.wt1,
    primaryRoot: fx.repo,
    worktreePath: fx.wt1,
    branch: "session/wt-1",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    lockWaitMs: 120,
    stamp: "2026-12-22T12-03-00-000Z",
  })

  assert.equal(res.ok, false)
  const text = res.problems.join("\n")
  assert.match(text, new RegExp(`PID ${process.pid}`))
  assert.match(text, /session\/holder/)
  assert.match(text, new RegExp(`ps -p ${process.pid}`))
  assert.match(text, /rattorney land/)
})

test("after_unlocked hooks run after rattorney-land.lock is released so a concurrent landing proceeds without waiting", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "one.txt", "from wt1\n", "work one")
  commitFile(fx.wt2, "two.txt", "from wt2\n", "work two")

  const lockPath = join(gitCommonDir(fx.repo), LAND_LOCK_FILE)
  const startedFlag = join(fx.root, "wt1-unlocked-started")
  const wt2DoneFlag = join(fx.root, "wt2-landed")
  const lockStateFile = join(fx.root, "lock-state-inside-unlocked.txt")
  const unlockedScript = join(fx.root, "wait-for-wt2.mjs")
  // wt1's after_unlocked records whether the lock file exists, signals wt2 to land, and waits
  // for wt2 to finish. If rattorney-land.lock were still held, wt2 would time out and deadlock.
  writeFileSync(
    unlockedScript,
    [
      "import { existsSync, writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(lockStateFile)}, existsSync(${JSON.stringify(lockPath)}) ? 'LOCKED' : 'UNLOCKED')`,
      `writeFileSync(${JSON.stringify(startedFlag)}, 'go')`,
      "const deadline = Date.now() + 10_000",
      `while (!existsSync(${JSON.stringify(wt2DoneFlag)}) && Date.now() < deadline) {`,
      "  await new Promise((r) => setTimeout(r, 25))",
      "}",
      `if (!existsSync(${JSON.stringify(wt2DoneFlag)})) process.exit(2)`,
    ].join("\n"),
    "utf8",
  )

  const land1 = landBranch({
    repoRoot: fx.wt1,
    primaryRoot: fx.repo,
    worktreePath: fx.wt1,
    branch: "session/wt-1",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    hooks: { before: [], after: [], afterUnlocked: [`node ${JSON.stringify(unlockedScript)}`], source: ".rattorney/land.json" },
    stamp: "2026-12-22T12-04-01-000Z",
  })

  // Wait until wt1 has released the lock and entered after_unlocked.
  const waitStart = Date.now()
  while (!existsSync(startedFlag) && Date.now() - waitStart < 10_000) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(existsSync(startedFlag), true, "wt1 entered after_unlocked")

  const res2 = await landBranch({
    repoRoot: fx.wt2,
    primaryRoot: fx.repo,
    worktreePath: fx.wt2,
    branch: "session/wt-2",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    lockWaitMs: 500,
    stamp: "2026-12-22T12-04-02-000Z",
  })
  assert.equal(res2.ok, true, `wt2 landed while wt1 after_unlocked was running: ${res2.problems.join("\n")}`)
  writeFileSync(wt2DoneFlag, "done")

  const res1 = await land1
  assert.equal(res1.ok, true, res1.problems.join("\n"))
  assert.equal(res1.afterRuns.length, 1)
  assert.equal(res1.afterRuns[0]?.ok, true, res1.afterRuns[0]?.output)
  assert.equal(readFileSync(lockStateFile, "utf8"), "UNLOCKED")
  assert.equal(existsSync(lockPath), false)
})
