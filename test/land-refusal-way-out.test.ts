import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { landBranch } from "../src/land/land-branch.js"
import {
  assertNamesCommand,
  commitInWorktree,
  fixtureEnv,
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

test("the landing of a commit without approval names the approval", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  commitInWorktree(fixture, "work.txt")
  const result = await landBranch(
    optionsOf(fixture, { commitGateEnabled: true, checkLedger: async () => ["no approval in the ledger"] }),
  )
  assert.equal(result.ok, false)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /rattorney commit approve/)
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
