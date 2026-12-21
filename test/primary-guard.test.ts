import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { landBranch } from "../src/land/land-branch.js"
import { guardedFastForward } from "../src/primary/guarded-fast-forward.js"

/**
 * Proves SRQ-RAT-163 — the guarded move of the base branch of the primary checkout and the
 * report of the landing.
 *
 * The cases are the cases of the fast-forward of the primary checkout: a dirty file that the fast-forward does not
 * touch survives it, a dirty file that it touches stops it, and the result of the landing
 * names what the landing left in the primary checkout.
 */

/** A repository with a remote, a primary checkout on the base branch and a linked worktree. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Build a scratch repository with a remote and a linked worktree that carries a commit. */
function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-primary-guard-")))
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
  git(["config", "user.email", "guard@test"])
  git(["config", "user.name", "Guard Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  // The branch changes a file that the primary checkout holds and adds a new one.
  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  writeFileSync(join(worktree, "README.md"), "the work of the branch\n")
  writeFileSync(join(worktree, "feature.txt"), "the work of the branch\n")
  git(["add", "-A"], worktree)
  git(["commit", "-q", "-m", "the work"], worktree)
  return { root, repo, worktree, remote }
}

/** The commit a ref stands at. */
function shaOf(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", ref], {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** The content of a file of a checkout. */
function contentOf(path: string): string {
  return readFileSync(path, "utf8")
}

/** The guarded move of the base branch of the primary checkout of a fixture. */
function guard(fixture: Fixture, tip: string) {
  return guardedFastForward({
    repoRoot: fixture.repo,
    checkoutPath: fixture.repo,
    base: "main",
    tip,
  })
}

/** The options of a landing of the branch of a fixture. */
function landOptions(fixture: Fixture): Parameters<typeof landBranch>[0] {
  return {
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: true,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-01-01",
  }
}

test("a dirty file that the fast-forward does not touch survives the fast-forward", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, true)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.worktree, "HEAD"))
  assert.notEqual(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "unrelated.txt")), "the uncommitted work\n")
})

test("a dirty file that the fast-forward touches stops the fast-forward", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, false)
  assert.deepEqual(result.overlapping, ["README.md"])
  assert.match(result.problems.join("\n"), /README\.md/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "README.md")), "the uncommitted work\n")
})

test("an untracked file that the fast-forward touches stops the fast-forward", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "feature.txt"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, false)
  assert.deepEqual(result.overlapping, ["feature.txt"])
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "feature.txt")), "the uncommitted work\n")
})

test("the file that the fast-forward does not touch is no obstacle", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")
  writeFileSync(join(fixture.repo, "other.txt"), "the work of another session\n")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  assert.equal(result.ok, false)
  assert.ok(!result.overlapping.includes("other.txt"))
  assert.match(result.problems.join("\n"), /are no obstacle/)
})

test("the refusal names the two ways out and no bypass", (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")

  const result = guard(fixture, shaOf(fixture.worktree, "HEAD"))

  const refusal = result.problems.join("\n")
  assert.match(refusal, /Two ways out/)
  assert.match(refusal, /Simon decides/)
  assert.ok(!refusal.includes("--no-verify"))
})

test("the landing refuses to move the base branch of a dirty primary checkout", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "README.md"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const result = await landBranch({ ...landOptions(fixture), remote: "" })

  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /README\.md/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(contentOf(join(fixture.repo, "README.md")), "the uncommitted work\n")
})

test("the landing moves the base branch and keeps the dirty file byte-identical", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")

  const result = await landBranch({ ...landOptions(fixture), remote: "" })

  assert.equal(result.ok, true)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.worktree, "HEAD"))
  assert.equal(contentOf(join(fixture.repo, "unrelated.txt")), "the uncommitted work\n")
})

test("the landing names the commits of the local base branch that it did not carry", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  // The local base branch holds a commit that the landing does not carry.
  writeFileSync(join(fixture.repo, "local.txt"), "the local work\n")
  execFileSync("git", ["add", "local.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "the local commit"], { cwd: fixture.repo, env })

  const result = await landBranch(landOptions(fixture))

  assert.equal(result.ok, true)
  assert.equal(result.localOnlyCommits.length, 1)
  assert.match(result.localOnlyCommits[0] ?? "", /the local commit/)
})

test("the landing names the uncommitted entries of the primary checkout", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")

  const result = await landBranch(landOptions(fixture))

  assert.equal(result.ok, true)
  assert.equal(result.uncommittedEntries.length, 1)
  assert.match(result.uncommittedEntries[0] ?? "", /unrelated\.txt/)
})

test("the landing names the uncommitted entries even when the worktree is removed", async (t) => {
  const fixture = makeFixture(t)
  writeFileSync(join(fixture.repo, "unrelated.txt"), "the uncommitted work\n")

  const result = await landBranch({ ...landOptions(fixture), keepWorktree: false })

  assert.equal(result.ok, true)
  assert.equal(result.uncommittedEntries.length, 1)
  assert.match(result.uncommittedEntries[0] ?? "", /unrelated\.txt/)
})
