import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { landBranch } from "../src/land/land-branch.js"
import { readLandHooksConfig } from "../src/land/land-hooks-config.js"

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

/** Build a scratch repository with a remote and a linked worktree. */
function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-hooks-")))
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

test("a command that runs before the landing and fails refuses the landing", async () => {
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

test("a command that runs after the landing and fails is a warning that names the command", async () => {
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
