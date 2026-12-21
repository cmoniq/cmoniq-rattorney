import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { commitInWorktree, fixtureEnv, landCli, makeFixture, removeFixture } from "./land-way-out-helpers.js"

/**
 * The nudge of the developer at the landing (SRQ-RAT-184).
 *
 * The landing names the tools that carry unreleased changes and creates nothing: the nudge
 * waits for the task that the maintenance of the workspace creates.
 */

test("the landing names the tools that carry unreleased changes and creates nothing", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  commitInWorktree(fixture, "work.txt")
  mkdirSync(join(fixture.worktree, ".rattorney"), { recursive: true })
  writeFileSync(
    join(fixture.worktree, ".rattorney", "release.json"),
    JSON.stringify(
      { project: "demo", status: { kind: "command", command: "node release-status.mjs" } },
      null,
      2,
    ),
    "utf8",
  )
  writeFileSync(
    join(fixture.worktree, "release-status.mjs"),
    `process.stdout.write(${JSON.stringify(
      JSON.stringify({ tools: [{ tool: "demo-tool", summary: "an unreleased FEAT commit" }] }),
    )})\n`,
    "utf8",
  )
  // The landing refuses a worktree that carries an uncommitted change.
  const env = fixtureEnv()
  execFileSync("git", ["add", "."], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-m", "the configuration of the release status"], { cwd: fixture.worktree, env })
  // The gate of the commits is off in the fixture: the test is about the report of the landing.
  execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: fixture.repo, env })

  const run = await landCli(fixture, ["land", "--remote", "origin"])
  assert.equal(run.code, 0, run.stderr)
  assert.match(run.stdout, /demo-tool: an unreleased FEAT commit/)
})
