import assert from "node:assert/strict"
import test, { after } from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { checkRealignUnchanged, runRealignChecks } from "../src/primary/realign-checks.js"
import {
  commitLocalWork,
  makeEquivalentTemplate,
  makeFixture,
  pushFile,
  realign,
  refsOf,
  shaOf,
} from "./primary-helpers.js"

/**
 * Proves SRQ-RAT-164 / TST-HRN-039: realignment of the primary checkout and every refusal case.
 *
 * Uses a once-built template repository copied per test so each case runs against a real
 * isolated git checkout + remote without repeating 20 setup git spawns per case.
 */

const TEMPLATE = makeEquivalentTemplate()
after(() => TEMPLATE.cleanup())

test("report without --apply and --json output inspect every check without changing main", async (t) => {
  const fixture = TEMPLATE.clone(t)
  const before = shaOf(fixture.repo, "main")

  const dry = await realign(fixture, ["primary", "realign"])
  assert.equal(dry.code, 0)
  assert.match(dry.output, /Every check passed/)
  assert.match(dry.output, /Nothing was changed\./)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.deepEqual(refsOf(fixture.repo, "refs/main-backup"), [])

  const jsonRun = await realign(fixture, ["primary", "realign", "--json"])
  assert.equal(jsonRun.code, 0)
  const report = JSON.parse(jsonRun.output) as {
    apply: boolean
    checks: Array<{ name: string; ok: boolean }>
    applied: boolean
  }
  assert.equal(report.apply, false)
  assert.equal(report.applied, false)
  assert.deepEqual(report.checks.map((c) => c.name), ["ahead", "cherry", "index", "operation"])
  assert.ok(report.checks.every((c) => c.ok))
})

test("realignment moves local main onto origin/main, writes backup ref, and preserves uncommitted and special-char files", async (t) => {
  const fixture = TEMPLATE.clone(t)
  const localSha = TEMPLATE.localSha
  pushFile(fixture, "other.txt", "the other work\n")
  writeFileSync(join(fixture.repo, "base.txt"), "the modified content\n")
  writeFileSync(join(fixture.repo, "untracked.txt"), "the untracked content\n")
  const weirdName = "a file with a space and a\nline break.txt"
  writeFileSync(join(fixture.repo, weirdName), "the uncommitted work\n")

  const { code, output } = await realign(fixture, ["primary", "realign", "--apply"])
  assert.equal(code, 0)
  assert.match(output, /is now origin\/main/)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.repo, "origin/main"))
  assert.notEqual(shaOf(fixture.repo, "main"), localSha)

  const backups = refsOf(fixture.repo, "refs/main-backup")
  assert.equal(backups.length, 1)
  const [ref, sha] = (backups[0] ?? "").split(" ")
  assert.match(ref ?? "", /^refs\/main-backup\/\d+-[0-9a-f]{9}$/)
  assert.equal(sha, localSha)

  assert.equal(readFileSync(join(fixture.repo, "base.txt"), "utf8"), "the modified content\n")
  assert.equal(readFileSync(join(fixture.repo, "untracked.txt"), "utf8"), "the untracked content\n")
  assert.equal(readFileSync(join(fixture.repo, weirdName), "utf8"), "the uncommitted work\n")
})

test("realignment accepts a lossless rebased commit whose context lines shifted upstream", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, env, encoding: "utf8" })

  writeFileSync(join(fixture.repo, "pkg.json"), '{\n  "files": [\n    "README.md"\n  ],\n  "scripts": {\n    "build": "tsc"\n  }\n}\n')
  git(["add", "pkg.json"], fixture.repo)
  git(["commit", "-q", "-m", "add pkg.json"], fixture.repo)
  git(["push", "-q", "origin", "main"], fixture.repo)

  writeFileSync(join(fixture.repo, "pkg.json"), '{\n  "files": [\n    "README.md",\n    "assets"\n  ],\n  "scripts": {\n    "build": "tsc"\n  }\n}\n')
  git(["add", "pkg.json"], fixture.repo)
  git(["commit", "-q", "-m", "add assets to files"], fixture.repo)
  const localSha = shaOf(fixture.repo, "main")

  git(["clone", "-q", fixture.remote, fixture.other], fixture.root)
  git(["config", "user.email", "other@test"], fixture.other)
  git(["config", "user.name", "Other Test"], fixture.other)
  git(["config", "core.hooksPath", "/dev/null"], fixture.other)
  writeFileSync(join(fixture.other, "pkg.json"), '{\n  "files": [\n    "README.md"\n  ],\n  "scripts": {\n    "build": "tsc && chmod +x dist/cli.js"\n  }\n}\n')
  git(["add", "pkg.json"], fixture.other)
  git(["commit", "-q", "-m", "update build script"], fixture.other)
  writeFileSync(join(fixture.other, "pkg.json"), '{\n  "files": [\n    "README.md",\n    "assets"\n  ],\n  "scripts": {\n    "build": "tsc && chmod +x dist/cli.js"\n  }\n}\n')
  git(["add", "pkg.json"], fixture.other)
  git(["commit", "-q", "-m", "rebased assets change"], fixture.other)
  git(["push", "-q", "origin", "main"], fixture.other)

  git(["fetch", "-q", "origin", "main"], fixture.repo)
  assert.match(git(["cherry", "origin/main", "main"], fixture.repo), /^\+ /)

  const dry = await realign(fixture, ["primary", "realign"])
  assert.equal(dry.code, 0)
  assert.match(dry.output, /verified by merge-tree/)
  assert.equal(shaOf(fixture.repo, "main"), localSha)

  const applied = await realign(fixture, ["primary", "realign", "--apply"])
  assert.equal(applied.code, 0)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.repo, "origin/main"))
  assert.equal(refsOf(fixture.repo, "refs/main-backup").length, 1)
})

test("realignment refuses dirty index states: staged, staged-and-deleted, intent-to-add, and unmerged entries", async (t) => {
  const env = gitEnvironment()

  // Staged file
  {
    const fixture = TEMPLATE.clone(t)
    writeFileSync(join(fixture.repo, "staged.txt"), "the staged work\n")
    execFileSync("git", ["add", "staged.txt"], { cwd: fixture.repo, env })
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /nothing is staged/)
    assert.equal(shaOf(fixture.repo, "main"), before)
    assert.equal(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: fixture.repo, env, encoding: "utf8" }).trim(), "staged.txt")
  }

  // Staged entry removed from worktree
  {
    const fixture = TEMPLATE.clone(t)
    writeFileSync(join(fixture.repo, "staged.txt"), "the staged content\n")
    execFileSync("git", ["add", "staged.txt"], { cwd: fixture.repo, env })
    rmSync(join(fixture.repo, "staged.txt"))
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /nothing is staged/)
    assert.equal(shaOf(fixture.repo, "main"), before)
    assert.equal(execFileSync("git", ["show", ":staged.txt"], { cwd: fixture.repo, env, encoding: "utf8" }), "the staged content\n")
  }

  // Intent to add
  {
    const fixture = TEMPLATE.clone(t)
    writeFileSync(join(fixture.repo, "intent.txt"), "intent\n")
    execFileSync("git", ["add", "-N", "intent.txt"], { cwd: fixture.repo, env })
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /intent to add/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }

  // Unmerged entry
  {
    const fixture = TEMPLATE.clone(t)
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: fixture.repo, env, input: "one\n", encoding: "utf8" }).trim()
    const index = `100644 ${blob} 1\tconflict.txt\n100644 ${blob} 2\tconflict.txt\n100644 ${blob} 3\tconflict.txt\n`
    execFileSync("git", ["update-index", "--index-info"], { cwd: fixture.repo, env, input: index })
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /unmerged/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }
})

test("realignment refuses active git locks and operations (index.lock, rebase-merge, MERGE_HEAD) without deleting locks", async (t) => {
  const fixture = TEMPLATE.clone(t)
  const before = shaOf(fixture.repo, "main")

  const lock = join(fixture.repo, ".git", "index.lock")
  writeFileSync(lock, "")
  const lockRes = await realign(fixture, ["primary", "realign", "--apply"])
  assert.equal(lockRes.code, 1)
  assert.match(lockRes.errors, /index\.lock/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.ok(existsSync(lock), "the lock was deleted")
  rmSync(lock)

  const rebaseDir = join(fixture.repo, ".git", "rebase-merge")
  mkdirSync(rebaseDir, { recursive: true })
  const rebaseRes = await realign(fixture, ["primary", "realign", "--apply"])
  assert.equal(rebaseRes.code, 1)
  assert.match(rebaseRes.errors, /no operation is in progress/)
  assert.equal(shaOf(fixture.repo, "main"), before)
  rmSync(rebaseDir, { recursive: true, force: true })

  const mergeHead = join(fixture.repo, ".git", "MERGE_HEAD")
  writeFileSync(mergeHead, "deadbeef\n")
  const mergeRes = await realign(fixture, ["primary", "realign", "--apply"])
  assert.equal(mergeRes.code, 1)
  assert.match(mergeRes.errors, /MERGE_HEAD/)
  assert.equal(shaOf(fixture.repo, "main"), before)
})

test("realignment refuses unreachable remote, overlapping uncommitted change, and concurrent base-branch move", async (t) => {
  const env = gitEnvironment()

  // Unreachable remote
  {
    const fixture = TEMPLATE.clone(t)
    execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], { cwd: fixture.repo, env })
    const before = shaOf(fixture.repo, "main")
    const { code } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }

  // Uncommitted change in the way of reset
  {
    const fixture = TEMPLATE.clone(t)
    pushFile(fixture, "shared.txt", "the upstream version\n")
    writeFileSync(join(fixture.repo, "shared.txt"), "the uncommitted work\n")
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /the reset was refused/)
    assert.equal(shaOf(fixture.repo, "main"), before)
    assert.equal(readFileSync(join(fixture.repo, "shared.txt"), "utf8"), "the uncommitted work\n")
  }

  // Base branch moves between checks and reset
  {
    const fixture = TEMPLATE.clone(t)
    execFileSync("git", ["fetch", "-q", "origin", "main"], { cwd: fixture.repo, env })
    const options = { checkoutPath: fixture.repo, base: "main", upstream: "origin/main" }
    const checks = runRealignChecks(options)
    assert.equal(checks.failed, 0)
    execFileSync("git", ["reset", "--hard", "origin/main"], { cwd: fixture.repo, env })
    const unchanged = checkRealignUnchanged(options, checks.mainSha, checks.upstreamSha)
    assert.equal(unchanged.ok, false)
    assert.match(unchanged.line, /they moved/)
  }
})

test("realignment refuses unequivalent, merge, context-shifted-with-extra, conflicting, and empty local commits", async (t) => {
  const env = gitEnvironment()
  const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, env, encoding: "utf8" })

  // Local commit without upstream equivalent
  {
    const fixture = makeFixture(t)
    commitLocalWork(fixture)
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /equivalent upstream/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }

  // Merge commit on local base branch
  {
    const fixture = makeFixture(t)
    git(["checkout", "-q", "-b", "side"], fixture.repo)
    writeFileSync(join(fixture.repo, "side.txt"), "the side work\n")
    git(["add", "side.txt"], fixture.repo)
    git(["commit", "-q", "-m", "the side commit"], fixture.repo)
    git(["checkout", "-q", "main"], fixture.repo)
    git(["merge", "-q", "--no-ff", "-m", "the merge", "side"], fixture.repo)
    const before = shaOf(fixture.repo, "main")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /no merge commit/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }

  // Context-shifted local commit carrying extra unlanded file
  {
    const fixture = makeFixture(t)
    writeFileSync(join(fixture.repo, "pkg.json"), '{\n  "files": [\n    "README.md"\n  ],\n  "scripts": {\n    "build": "tsc"\n  }\n}\n')
    git(["add", "pkg.json"], fixture.repo)
    git(["commit", "-q", "-m", "add pkg.json"], fixture.repo)
    git(["push", "-q", "origin", "main"], fixture.repo)
    writeFileSync(join(fixture.repo, "pkg.json"), '{\n  "files": [\n    "README.md",\n    "assets"\n  ],\n  "scripts": {\n    "build": "tsc"\n  }\n}\n')
    writeFileSync(join(fixture.repo, "unlanded.txt"), "only on local main\n")
    git(["add", "-A"], fixture.repo)
    git(["commit", "-q", "-m", "local change with extra file"], fixture.repo)
    const before = shaOf(fixture.repo, "main")
    git(["clone", "-q", fixture.remote, fixture.other], fixture.root)
    git(["config", "user.email", "other@test"], fixture.other)
    git(["config", "user.name", "Other Test"], fixture.other)
    git(["config", "core.hooksPath", "/dev/null"], fixture.other)
    writeFileSync(join(fixture.other, "pkg.json"), '{\n  "files": [\n    "README.md",\n    "assets"\n  ],\n  "scripts": {\n    "build": "tsc && chmod +x dist/cli.js"\n  }\n}\n')
    git(["add", "pkg.json"], fixture.other)
    git(["commit", "-q", "-m", "upstream partial"], fixture.other)
    git(["push", "-q", "origin", "main"], fixture.other)
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /equivalent upstream/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }

  // Conflicting local commit
  {
    const fixture = makeFixture(t)
    writeFileSync(join(fixture.repo, "base.txt"), "local version\n")
    git(["add", "base.txt"], fixture.repo)
    git(["commit", "-q", "-m", "local edit"], fixture.repo)
    const before = shaOf(fixture.repo, "main")
    git(["clone", "-q", fixture.remote, fixture.other], fixture.root)
    git(["config", "user.email", "other@test"], fixture.other)
    git(["config", "user.name", "Other Test"], fixture.other)
    git(["config", "core.hooksPath", "/dev/null"], fixture.other)
    writeFileSync(join(fixture.other, "base.txt"), "upstream conflicting version\n")
    git(["add", "base.txt"], fixture.other)
    git(["commit", "-q", "-m", "upstream conflicting edit"], fixture.other)
    git(["push", "-q", "origin", "main"], fixture.other)
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /equivalent upstream/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }

  // Empty local commit without upstream equivalent
  {
    const fixture = makeFixture(t)
    git(["commit", "-q", "--allow-empty", "-m", "empty local commit"], fixture.repo)
    const before = shaOf(fixture.repo, "main")
    git(["clone", "-q", fixture.remote, fixture.other], fixture.root)
    git(["config", "user.email", "other@test"], fixture.other)
    git(["config", "user.name", "Other Test"], fixture.other)
    git(["config", "core.hooksPath", "/dev/null"], fixture.other)
    pushFile(fixture, "upstream.txt", "upstream work\n")
    const { code, errors } = await realign(fixture, ["primary", "realign", "--apply"])
    assert.equal(code, 1)
    assert.match(errors, /equivalent upstream/)
    assert.equal(shaOf(fixture.repo, "main"), before)
  }
})
