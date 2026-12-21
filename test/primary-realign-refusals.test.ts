import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { checkRealignUnchanged, runRealignChecks } from "../src/primary/realign-checks.js"
import {
  commitLocalWork,
  makeFixture,
  pushEquivalentCommit,
  pushFile,
  realign,
  shaOf,
} from "./primary-helpers.js"

/**
 * Proves the refusals of the realignment of the primary checkout (SRQ-RAT-164).
 *
 * The cases are the cases of the realignment: a
 * local commit without an equivalent upstream, a staged entry, an entry added with the
 * intent to add, an unmerged entry, a lock that lies, a running operation, a merge commit
 * and a remote that does not answer each stop the realignment, and none of them changes the
 * local base branch.
 */

test("the realignment refuses a local commit without an equivalent upstream", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /equivalent upstream/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("the realignment refuses when something is staged", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "staged.txt"), "the staged work\n")
  execFileSync("git", ["add", "staged.txt"], { cwd: fixture.repo, env })
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /nothing is staged/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  }).trim()
  assert.equal(staged, "staged.txt")
})

test("the realignment refuses a staged entry that is gone from the worktree", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "staged.txt"), "the staged content\n")
  execFileSync("git", ["add", "staged.txt"], { cwd: fixture.repo, env })
  rmSync(join(fixture.repo, "staged.txt"))
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /nothing is staged/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  const staged = execFileSync("git", ["show", ":staged.txt"], {
    cwd: fixture.repo,
    env,
    encoding: "utf8",
  })
  assert.equal(staged, "the staged content\n")
})

test("the realignment refuses an entry that was added with the intent to add", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "intent.txt"), "intent\n")
  execFileSync("git", ["add", "-N", "intent.txt"], { cwd: fixture.repo, env })
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /intent to add/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("the realignment refuses an unmerged entry", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const env = gitEnvironment()
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: fixture.repo,
    env,
    input: "one\n",
    encoding: "utf8",
  }).trim()
  const index = `100644 ${blob} 1\tconflict.txt\n100644 ${blob} 2\tconflict.txt\n100644 ${blob} 3\tconflict.txt\n`
  execFileSync("git", ["update-index", "--index-info"], {
    cwd: fixture.repo,
    env,
    input: index,
  })
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /unmerged/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("the realignment refuses a lock that lies, and never deletes it", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const lock = join(fixture.repo, ".git", "index.lock")
  writeFileSync(lock, "")
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /index\.lock/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.ok(existsSync(lock), "the lock was deleted")
})

test("the realignment refuses while a rebase is running", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  mkdirSync(join(fixture.repo, ".git", "rebase-merge"), { recursive: true })
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /no operation is in progress/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("the realignment refuses while a merge runs", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  writeFileSync(join(fixture.repo, ".git", "MERGE_HEAD"), "deadbeef\n")
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /MERGE_HEAD/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("the realignment refuses a merge commit on the local base branch", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  execFileSync("git", ["checkout", "-q", "-b", "side"], { cwd: fixture.repo, env })
  writeFileSync(join(fixture.repo, "side.txt"), "the side work\n")
  execFileSync("git", ["add", "side.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "the side commit"], { cwd: fixture.repo, env })
  execFileSync("git", ["checkout", "-q", "main"], { cwd: fixture.repo, env })
  execFileSync("git", ["merge", "-q", "--no-ff", "-m", "the merge", "side"], {
    cwd: fixture.repo,
    env,
  })
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /no merge commit/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("a remote that does not answer changes nothing", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const env = gitEnvironment()
  execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], {
    cwd: fixture.repo,
    env,
  })
  const before = shaOf(fixture.repo, "main")

  const { code } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("the realignment refuses when the change is in the way of the reset", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  // The remote adds a file that the primary checkout carries uncommitted.
  pushFile(fixture, "shared.txt", "the upstream version\n")
  writeFileSync(join(fixture.repo, "shared.txt"), "the uncommitted work\n")
  const before = shaOf(fixture.repo, "main")

  const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 1)
  assert.match(errors, /the reset was refused/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.equal(readFileSync(join(fixture.repo, "shared.txt"), "utf8"), "the uncommitted work\n")
})

test("the realignment refuses when the base branch moves between the checks and the reset", (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const env = gitEnvironment()
  execFileSync("git", ["fetch", "origin", "main"], { cwd: fixture.repo, env })
  const options = { checkoutPath: fixture.repo, base: "main", upstream: "origin/main" }
  const checks = runRealignChecks(options)
  assert.equal(checks.failed, 0)

  // The base branch moves after the checks have read it.
  execFileSync("git", ["reset", "--hard", "origin/main"], { cwd: fixture.repo, env })
  const unchanged = checkRealignUnchanged(options, checks.mainSha, checks.upstreamSha)

  assert.equal(unchanged.ok, false)
  assert.match(unchanged.line, /they moved/)
})
