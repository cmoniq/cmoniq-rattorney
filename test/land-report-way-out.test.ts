import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import {
  assertNamesCommand,
  fixtureEnv,
  landCli,
  makeFixture,
  removeFixture,
} from "./land-way-out-helpers.js"

/**
 * Every open end that a landing leaves behind names the command that resolves it (SRQ-RAT-168).
 *
 * The open ends are the deferred push, the local-only commits of the base branch and the
 * uncommitted work of the primary checkout.
 */

/** Turn the commit gate off in the fixture, so that the landing does not ask for an approval. */
function withoutCommitGate(repo: string): void {
  execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: repo, env: fixtureEnv() })
}

test("the report of a landing names the realignment of the local base branch", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  withoutCommitGate(fixture.repo)
  writeFileSync(join(fixture.repo, "local.txt"), "local\n")
  execFileSync("git", ["add", "."], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-m", "local work"], { cwd: fixture.repo, env })
  const run = await landCli(fixture, ["land", "--remote", "origin"])
  assert.equal(run.code, 0)
  assertNamesCommand(run.stdout)
  assert.match(run.stdout, /rattorney primary realign/)
})

test("the report of a landing names the command that commits or stashes the work of the primary checkout", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  withoutCommitGate(fixture.repo)
  writeFileSync(join(fixture.repo, "uncommitted.txt"), "work\n")
  const run = await landCli(fixture, ["land", "--remote", "origin"])
  assert.equal(run.code, 0)
  assertNamesCommand(run.stdout)
  assert.match(run.stdout, /git stash/)
})

test("the refusal when a configured remote does not answer names both retry and --local way-outs", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  withoutCommitGate(fixture.repo)
  execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], { cwd: fixture.repo, env })
  const store = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: "http://127.0.0.1:1", token: "t", timeoutMs: 300 }),
    cacheDir: join(fixture.root, "cache"),
    sessionId: "ses_land_way_out_unreachable",
  })
  const run = await landCli(fixture, ["land"], store)
  assert.equal(run.code, 1)
  assertNamesCommand(run.stderr)
  assert.match(run.stderr, /rattorney land --base main --remote origin/)
  assert.match(run.stderr, /rattorney land --base main --local/)
})

test("the report of a landing whose push waits names the sync and the push", async (t) => {
  const fixture = makeFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  withoutCommitGate(fixture.repo)
  // Explicit --local on a remote-tracked repo lands locally and names the deferred push.
  execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], { cwd: fixture.repo, env })
  const store = new CachedRemoteStore({
    remote: new RemoteHttpStore({ url: "http://127.0.0.1:1", token: "t", timeoutMs: 300 }),
    cacheDir: join(fixture.root, "cache"),
    sessionId: "ses_land_way_out",
  })
  const run = await landCli(fixture, ["land", "--local"], store)
  assert.equal(run.code, 0)
  assertNamesCommand(run.stdout)
  assert.match(run.stdout, /rattorney sync/)
  assert.match(run.stdout, /git push/)
})
