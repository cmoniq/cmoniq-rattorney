import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { landBranch } from "../src/land/land-branch.js"
import { MemoryStore } from "../src/store/memory.js"
import {
  assertNamesCommand,
  commitInWorktree,
  fixtureEnv,
  landCli,
  makeFixture,
  optionsOf,
  removeFixture,
} from "./land-way-out-helpers.js"

/**
 * Every refusal of a landing names the command that resolves it (SRQ-RAT-168).
 *
 * Each refusal is produced by a landing of its own, and the message of that landing has to
 * name the command that resolves it.
 */

test("the landing in the primary checkout names the worktree of the branch", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const result = await landBranch(
    optionsOf(fixture, {
      repoRoot: fixture.repo,
      worktreePath: fixture.repo,
      isPrimaryCheckout: true,
      branch: "main",
    }),
  )
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /rattorney land/)
})

test("the landing of the base branch names the worktree of the branch", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const result = await landBranch(optionsOf(fixture, { branch: "main", base: "main" }))
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
})

test("the landing of a dirty worktree names the command that commits or stashes the change", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  writeFileSync(join(fixture.worktree, "dirty.txt"), "work\n")
  const result = await landBranch(optionsOf(fixture))
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /git stash/)
})

test("the landing of a branch with merge commits names the rebase", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  commitInWorktree(fixture, "work.txt")
  writeFileSync(join(fixture.repo, "main.txt"), "main\n")
  execFileSync("git", ["add", "."], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-m", "main moves"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
  execFileSync("git", ["merge", "--no-ff", "-m", "merge main", "origin/main"], { cwd: fixture.worktree, env })
  const result = await landBranch(optionsOf(fixture))
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /git rebase/)
})

test("the landing of an unknown base branch names the fetch", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const result = await landBranch(optionsOf(fixture, { base: "nope" }))
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /git fetch/)
})

test("the landing of a commit without approval names the attest command", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  commitInWorktree(fixture, "work.txt")
  const result = await landBranch(
    optionsOf(fixture, { commitGateEnabled: true, checkLedger: async () => ["no approval in the ledger"] }),
  )
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /rattorney commit attest --sha /)
})

test("running the unapproved-commit way-out command records the commit in the ledger and lets land succeed", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  execFileSync("git", ["config", "rattorney.commitGate", "true"], { cwd: fixture.repo, env })
  execFileSync("git", ["config", "rattorney.commitFormat", "false"], { cwd: fixture.repo, env })
  commitInWorktree(fixture, "rebased.txt")
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.worktree, env, encoding: "utf8" }).trim()

  const store = new MemoryStore()
  const refused = await landCli(fixture, ["land", "--local"], store)
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, new RegExp(`rattorney commit attest --sha ${sha} --request <request-id>`))

  const previousSession = process.env.RATTORNEY_SESSION_ID
  process.env.RATTORNEY_SESSION_ID = "ses-recovery"
  t.after(() => {
    if (previousSession === undefined) delete process.env.RATTORNEY_SESSION_ID
    else process.env.RATTORNEY_SESSION_ID = previousSession
  })

  const attested = await landCli(fixture, ["commit", "attest", "--sha", sha, "--request", "req-recovery"], store)
  assert.equal(attested.code, 0, attested.stderr)

  const entry = await landCli(fixture, ["commit", "ledger-entry", "--sha", sha], store)
  assert.equal(entry.code, 0, entry.stderr)
  assert.match(entry.stdout, /request req-recovery/)
  assert.match(entry.stdout, /session ses-recovery/)

  const landed = await landCli(fixture, ["land", "--local"], store)
  assert.equal(landed.code, 0, landed.stderr)
  const mainSha = execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
  assert.equal(mainSha, sha)
})

test("the landing of a commit without the declared header names the amend", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  commitInWorktree(fixture, "work.txt")
  const result = await landBranch(
    optionsOf(fixture, {
      commitGateEnabled: true,
      commitFormatEnabled: true,
      checkCommitFormat: async () => ["the header is missing"],
    }),
  )
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /git commit --amend/)
})

test("the landing that stops on a conflict names the way out of the conflict", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  const git = (cwd: string, args: string[]): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  writeFileSync(join(fixture.repo, "README.md"), "main wins\n")
  git(fixture.repo, ["commit", "-am", "main wins"])
  git(fixture.repo, ["push", "-q", "origin", "main"])
  writeFileSync(join(fixture.worktree, "README.md"), "branch wins\n")
  git(fixture.worktree, ["commit", "-am", "branch wins"])
  const result = await landBranch(optionsOf(fixture))
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /rattorney land/)
})

test("the landing whose push is refused names the landing again", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  commitInWorktree(fixture, "work.txt")
  // The remote takes no new object, so the push of the landing is refused.
  execFileSync("chmod", ["-R", "a-w", fixture.remote])
  const result = await landBranch(optionsOf(fixture))
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /rattorney land/)
})
