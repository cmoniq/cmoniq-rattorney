// Proves serialized repo land lock and before/after_rebase/after/after_unlocked hooks.
import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { landBranch } from "../src/land/land-branch.js"
import { readLandHooksConfig } from "../src/land/land-hooks-config.js"
import { gitCommonDir } from "../src/hooks/git-checkout.js"
import { acquireLandLock, LAND_LOCK_FILE } from "../src/land/land-lock.js"
import { createWorktreeTemplate, initStandardWorktreeFixture } from "./git-worktree-template.js"

// --- land-hooks.test.ts ---
{
/**
 * Proves SRQ-RAT-153 and SRQ-RAT-161 — the commands of the repository around its landings.
 *
 * Every test works in a scratch repository of its own, with a bare repository as the remote:
 * the hooks of this machine are turned off in it (`core.hooksPath=/dev/null`), so nothing
 * outside the scratch directory is touched.
 */

/** A repository with a remote and a linked worktree that carries a commit. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

const HOOKS_TEMPLATE = createWorktreeTemplate("rattorney-hooks-", (fixture) =>
  initStandardWorktreeFixture(fixture),
)

/** Build a scratch repository with a remote and a linked worktree. */
function makeFixture(): Fixture {
  return HOOKS_TEMPLATE.clone()
}

/** The landing of the branch of a fixture, with the checks of the features turned off. */
function land(
  fixture: Fixture,
  overrides: Partial<Parameters<typeof landBranch>[0]> = {},
): ReturnType<typeof landBranch> {
  return landBranch({
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: true,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    documentationWarningEnabled: false,
    commitGateEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-01-01",
    ...overrides,
  })
}

/** Write the commands of the landings into the worktree of a fixture and commit them. */
function writeHooks(fixture: Fixture, hooks: unknown): void {
  mkdirSync(join(fixture.worktree, ".rattorney"), { recursive: true })
  writeFileSync(join(fixture.worktree, ".rattorney", "land.json"), JSON.stringify(hooks, null, 2))
  const env = gitEnvironment()
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: fixture.worktree, env, encoding: "utf8" })
  git(["add", "-A"])
  git(["commit", "-q", "-m", "the commands of the landings"])
}

/** The commit the base branch of a fixture carries. */
function baseOf(fixture: Fixture): string {
  return execFileSync("git", ["rev-parse", "main"], {
    cwd: fixture.repo,
    encoding: "utf8",
  }).trim()
}

/** The commit the base branch of the remote of a fixture carries. */
function remoteBaseOf(fixture: Fixture): string {
  return execFileSync("git", ["rev-parse", "origin/main"], {
    cwd: fixture.repo,
    encoding: "utf8",
  }).trim()
}

test("the configuration of the commands of the landings is read from the repository", () => {
  const fixture = makeFixture()
  writeHooks(fixture, {
    before: ["first"],
    after_rebase: ["recheck"],
    after: ["second", "third"],
    after_unlocked: ["fourth"],
  })
  const hooks = readLandHooksConfig(fixture.worktree)
  assert.ok(hooks)
  assert.deepEqual([...hooks.before], ["first"])
  assert.deepEqual([...(hooks.afterRebase ?? [])], ["recheck"])
  assert.deepEqual([...hooks.after], ["second", "third"])
  assert.deepEqual([...(hooks.afterUnlocked ?? [])], ["fourth"])
})

test("a repository without the file runs no command of its own", () => {
  const fixture = makeFixture()
  assert.equal(readLandHooksConfig(fixture.worktree), undefined)
})

test("a file that cannot be read is a refusal that names the file", () => {
  const fixture = makeFixture()
  writeHooks(fixture, { before: "not a list" })
  assert.throws(() => readLandHooksConfig(fixture.worktree), /must be an array of non-empty commands/)
})

test("WF-RAT-07: a command that runs before the landing and fails refuses the landing", async () => {
  const fixture = makeFixture()
  writeHooks(fixture, { before: ["exit 3"], after: [] })
  const before = baseOf(fixture)
  const result = await land(fixture, {
    hooks: readLandHooksConfig(fixture.worktree),
  })
  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /failed before the landing/)
  // Nothing is changed: the base branch still carries the commit it carried before.
  assert.equal(baseOf(fixture), before)
})

test("the commands that run after the landing read the landing from the environment", async () => {
  const fixture = makeFixture()
  const before = baseOf(fixture)
  const marker = join(fixture.root, "env.txt")
  writeHooks(fixture, {
    before: [],
    after: [
      `printf '%s\\n%s\\n%s\\n%s\\n' "$RATTORNEY_BASE_SHA" "$RATTORNEY_LANDED_SHA" "$RATTORNEY_PUSHED" "$RATTORNEY_CHANGED_PATHS" > ${marker}`,
    ],
  })
  const result = await land(fixture, { hooks: readLandHooksConfig(fixture.worktree) })
  assert.equal(result.ok, true)
  const values = readFileSync(marker, "utf8").split("\n")
  assert.equal(values[0], before)
  assert.equal(values[1], result.landedSha)
  assert.equal(baseOf(fixture), result.landedSha)
  assert.equal(values[2], "true")
  assert.match(values.slice(3).join("\n"), /feature\.txt/)
})

test("WF-RAT-07: a command that runs after the landing and fails is a warning that names the command", async () => {
  const fixture = makeFixture()
  writeHooks(fixture, { before: [], after: ["exit 4"] })
  const result = await land(fixture, { hooks: readLandHooksConfig(fixture.worktree) })
  assert.equal(result.ok, true)
  assert.equal(result.afterRuns.length, 1)
  assert.equal(result.afterRuns[0]?.ok, false)
  assert.equal(result.afterRuns[0]?.code, 4)
  // The landing stands: the commit is in the base branch of the remote.
  assert.equal(remoteBaseOf(fixture), result.landedSha)
})

test("the commands after the landing run in the primary checkout, also when the landing removed the worktree", async () => {
  const fixture = makeFixture()
  const marker = join(fixture.root, "cwd.txt")
  writeHooks(fixture, { before: [], after: [`printf '%s\\n%s\\n' "$PWD" "$RATTORNEY_CHANGED_PATHS" > ${marker}`] })
  const result = await land(fixture, {
    hooks: readLandHooksConfig(fixture.worktree),
    keepWorktree: false,
    primaryRoot: fixture.repo,
  })
  assert.equal(result.ok, true)
  assert.equal(result.afterRuns[0]?.ok, true, result.afterRuns[0]?.output)
  const [cwd, ...paths] = readFileSync(marker, "utf8").split("\n")
  assert.equal(cwd, fixture.repo)
  assert.match(paths.join("\n"), /feature\.txt/)
})

test("after_rebase is skipped when the branch is already based on latest upstream", async () => {
  const fixture = makeFixture()
  const marker = join(fixture.root, "after-rebase-ran.txt")
  writeHooks(fixture, { before: [], after_rebase: [`printf ran > ${marker}`], after: [] })
  const result = await land(fixture, { hooks: readLandHooksConfig(fixture.worktree) })
  assert.equal(result.ok, true, result.problems.join("\n"))
  assert.throws(() => readFileSync(marker, "utf8"))
})

test("after_rebase runs with base/head/paths env when upstream moved before rebase", async () => {
  const fixture = makeFixture()
  const previousBase = baseOf(fixture)
  const marker = join(fixture.root, "after-rebase-env.txt")
  writeHooks(fixture, {
    before: [],
    after_rebase: [
      `printf '%s\\n%s\\n%s\\n%s\\n' "$RATTORNEY_BASE_SHA" "$RATTORNEY_PREVIOUS_BASE_SHA" "$RATTORNEY_HEAD_SHA" "$RATTORNEY_CHANGED_PATHS" > ${marker}`,
    ],
    after: [],
  })

  // Advance origin/main with a non-overlapping commit so rebase moves the base.
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "upstream.txt"), "from main\n")
  execFileSync("git", ["add", "upstream.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "advance main"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
  const newBase = remoteBaseOf(fixture)

  const result = await land(fixture, { hooks: readLandHooksConfig(fixture.worktree) })
  assert.equal(result.ok, true, result.problems.join("\n"))
  const [envBase, envPrevBase, envHead, ...envPaths] = readFileSync(marker, "utf8").split("\n")
  assert.equal(envBase, newBase)
  assert.equal(envPrevBase, previousBase)
  assert.equal(envHead, result.landedSha)
  assert.match(envPaths.join("\n"), /feature\.txt/)
})

test("failing after_rebase refuses the push, keeps backup ref, re-runs on retry, and succeeds after a fix", async () => {
  const fixture = makeFixture()
  const env = gitEnvironment()
  writeHooks(fixture, {
    before: [],
    after_rebase: ["test -f fixed.txt"],
    after: [],
  })

  // Advance origin/main so rebase actually changes the base.
  writeFileSync(join(fixture.repo, "upstream.txt"), "from main\n")
  execFileSync("git", ["add", "upstream.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "advance main"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
  const remoteBefore = remoteBaseOf(fixture)

  const hooks = readLandHooksConfig(fixture.worktree)
  const failed = await land(fixture, { hooks })
  assert.equal(failed.ok, false)
  assert.equal(remoteBaseOf(fixture), remoteBefore)
  assert.match(failed.problems.join("\n"), /failed after the rebase/)
  assert.match(failed.problems.join("\n"), /git reset --hard refs\/land-backup\/feature\/x/)

  // Retrying without fixing must still execute after_rebase and refuse again.
  const retryUnfixed = await land(fixture, { hooks })
  assert.equal(retryUnfixed.ok, false)
  assert.equal(remoteBaseOf(fixture), remoteBefore)

  // Fixing in a new commit lets after_rebase pass and clears the backup ref.
  writeFileSync(join(fixture.worktree, "fixed.txt"), "fixed\n")
  execFileSync("git", ["add", "fixed.txt"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", "fix post-rebase break"], { cwd: fixture.worktree, env })

  const fixed = await land(fixture, { hooks })
  assert.equal(fixed.ok, true, fixed.problems.join("\n"))
  assert.equal(remoteBaseOf(fixture), fixed.landedSha)
  const leftoverBackup = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/land-backup/feature/x"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.equal(leftoverBackup, "")
})

test("declaring both after_rebase and afterRebase is refused loudly", () => {
  const fixture = makeFixture()
  writeHooks(fixture, { after_rebase: ["one"], afterRebase: ["two"] })
  assert.throws(() => readLandHooksConfig(fixture.worktree), /keep only "after_rebase"/)
})

test("declaring both after_unlocked and afterUnlocked is refused loudly", () => {
  const fixture = makeFixture()
  writeHooks(fixture, { after_unlocked: ["one"], afterUnlocked: ["two"] })
  assert.throws(() => readLandHooksConfig(fixture.worktree), /keep only "after_unlocked"/)
})

test("after_unlocked commands run with the landing environment after lock release and report failures as warnings", async () => {
  const fixture = makeFixture()
  const before = baseOf(fixture)
  const marker = join(fixture.root, "unlocked-env.txt")
  writeHooks(fixture, {
    before: [],
    after: [],
    after_unlocked: [
      `printf '%s\\n%s\\n%s\\n%s\\n' "$RATTORNEY_BASE_SHA" "$RATTORNEY_LANDED_SHA" "$RATTORNEY_PUSHED" "$RATTORNEY_CHANGED_PATHS" > ${marker}`,
      "exit 5",
    ],
  })
  const result = await land(fixture, {
    primaryRoot: fixture.repo,
    hooks: readLandHooksConfig(fixture.worktree),
  })
  assert.equal(result.ok, true)
  assert.equal(result.afterRuns.length, 2)
  assert.equal(result.afterRuns[0]?.ok, true)
  assert.equal(result.afterRuns[1]?.ok, false)
  assert.equal(result.afterRuns[1]?.code, 5)
  const values = readFileSync(marker, "utf8").split("\n")
  assert.equal(values[0], before)
  assert.equal(values[1], result.landedSha)
  assert.equal(values[2], "true")
  assert.match(values.slice(3).join("\n"), /feature\.txt/)
})

test("land preflight refuses a stale worktree index.lock with recovery way out and land hooks run with GIT_OPTIONAL_LOCKS=0", async () => {
  const fixture = makeFixture()
  const wtGitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
    cwd: fixture.worktree,
    encoding: "utf8",
  }).trim()
  const lockPath = join(wtGitDir, "index.lock")

  // 1. Pre-existing 0-byte worktree index.lock causes land preflight to refuse cleanly naming the lock path.
  writeFileSync(lockPath, "")
  const blocked = await land(fixture)
  assert.equal(blocked.ok, false)
  assert.ok(
    blocked.problems.some((line) => line.includes(lockPath) && line.includes("rm -f")),
    `expected preflight refusal naming ${lockPath} and rm -f way out, got: ${blocked.problems.join("\n")}`,
  )
  rmSync(lockPath, { force: true })

  // 2. After clearing the lock, land hooks receive GIT_OPTIONAL_LOCKS=0 across before, after, and after_unlocked.
  const seenFile = join(fixture.root, "optional-locks.log")
  const record = (phase: string) =>
    `node -e 'require("node:fs").appendFileSync(${JSON.stringify(seenFile)}, "${phase}=" + (process.env.GIT_OPTIONAL_LOCKS ?? "") + "\\n")'`
  const ok = await land(fixture, {
    hooks: {
      before: [record("before")],
      after: [record("after")],
      afterUnlocked: [record("after_unlocked")],
      source: ".rattorney/land.json",
    },
  })
  assert.equal(ok.ok, true, ok.problems.join("\n"))
  const recorded = readFileSync(seenFile, "utf8").trim().split("\n")
  assert.deepEqual(recorded, ["before=0", "after=0", "after_unlocked=0"])
  assert.equal(existsSync(lockPath), false, "worktree index.lock must not remain after landing")
})
}

// --- land-parallel.test.ts ---
{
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

test("before hooks run before rattorney-land.lock is acquired so a slow before hook does not block a concurrent landing", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "one.txt", "from wt1\n", "work one")
  commitFile(fx.wt2, "two.txt", "from wt2\n", "work two")

  const lockPath = join(gitCommonDir(fx.repo), LAND_LOCK_FILE)
  const startedFlag = join(fx.root, "wt1-before-started")
  const wt2DoneFlag = join(fx.root, "wt2-landed-during-before")
  const lockStateFile = join(fx.root, "lock-state-inside-before.txt")
  const beforeScript = join(fx.root, "wait-in-before.mjs")
  writeFileSync(
    beforeScript,
    [
      "import { existsSync, writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(lockStateFile)}, existsSync(${JSON.stringify(lockPath)}) ? 'LOCKED' : 'UNLOCKED')`,
      `writeFileSync(${JSON.stringify(startedFlag)}, 'go')`,
      "const deadline = Date.now() + 10_000",
      `while (!existsSync(${JSON.stringify(wt2DoneFlag)}) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))`,
      `if (!existsSync(${JSON.stringify(wt2DoneFlag)})) process.exit(2)`,
    ].join("\n"),
    "utf8",
  )

  const opts = (wt: string, branch: string, extra: Partial<Parameters<typeof landBranch>[0]> = {}): Parameters<typeof landBranch>[0] => ({
    repoRoot: wt, primaryRoot: fx.repo, worktreePath: wt, branch, base: "main", remote: "origin",
    dryRun: false, keepWorktree: false, isPrimaryCheckout: false, commitFormatEnabled: false,
    commitGateEnabled: false, documentationWarningEnabled: false, checkCommitFormat: () => [], checkLedger: () => [],
    stamp: "2026-12-30T10-20-00-000Z",
    ...extra,
  })
  const land1 = landBranch(opts(fx.wt1, "session/wt-1", {
    hooks: { before: [`node ${JSON.stringify(beforeScript)}`], after: [], source: ".rattorney/land.json" },
    stamp: "2026-12-30T10-20-01-000Z",
  }))

  const waitStart = Date.now()
  while (!existsSync(startedFlag) && Date.now() - waitStart < 10_000) await new Promise((r) => setTimeout(r, 20))
  assert.equal(existsSync(startedFlag), true, "wt1 entered before hook without waiting")

  const res2 = await landBranch(opts(fx.wt2, "session/wt-2", { lockWaitMs: 500, stamp: "2026-12-30T10-20-02-000Z" }))
  assert.equal(res2.ok, true, `wt2 landed while wt1 before hook was running: ${res2.problems.join("\n")}`)
  writeFileSync(wt2DoneFlag, "done")

  const res1 = await land1
  assert.equal(res1.ok, true, res1.problems.join("\n"))
  assert.equal(readFileSync(lockStateFile, "utf8"), "UNLOCKED")
  assert.equal(existsSync(lockPath), false)
  assert.equal(existsSync(join(fx.repo, "one.txt")), true)
  assert.equal(existsSync(join(fx.repo, "two.txt")), true)
})

test("a failing before hook refuses immediately without waiting for or holding rattorney-land.lock", async (t) => {
  const fx = makeParallelFixture(t)
  commitFile(fx.wt1, "one.txt", "from wt1\n", "work one")
  const held = await acquireLandLock({ repoRoot: fx.repo, branch: "session/holder", base: "main" })
  assert.equal(held.ok, true)
  t.after(() => { if (held.ok) held.release() })

  const res = await landBranch({
    repoRoot: fx.wt1, primaryRoot: fx.repo, worktreePath: fx.wt1, branch: "session/wt-1", base: "main", remote: "origin",
    dryRun: false, keepWorktree: true, isPrimaryCheckout: false, commitFormatEnabled: false,
    commitGateEnabled: false, documentationWarningEnabled: false, checkCommitFormat: () => [], checkLedger: () => [],
    hooks: { before: ["exit 3"], after: [], source: ".rattorney/land.json" }, lockWaitMs: 50, stamp: "2026-12-30T10-21-00-000Z",
  })
  assert.equal(res.ok, false)
  assert.match(res.problems.join("\n"), /failed before the landing/)
  assert.doesNotMatch(res.problems.join("\n"), /held the repository landing lock/)
})
}
