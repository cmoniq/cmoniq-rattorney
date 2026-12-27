import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseReleaseStatus, readReleaseStatusConfig, ReleaseStatusConfigError, releaseStatusLines } from "../src/core/release-status.js"
import { holdsOpenTask } from "../src/core/release-tasks.js"
import type { Task } from "../src/core/work-model.js"
import { parseMarkedJson } from "./work-cli-helpers.js"
import { ANSWER, makeReleaseWorkspace, nameStatusCommand, runReleaseCli } from "./make_release_fixture.js"
import { execFileSync } from "node:child_process"
import { commitInWorktree, fixtureEnv, landCli, makeFixture, removeFixture } from "./land-way-out-helpers.js"

// --- release-status.test.ts ---
{
/**
 * The release status of a repository (SRQ-RAT-183).
 *
 * A repository names the command that answers which of its published things wait for a
 * release; rattorney asks the command, creates the tasks it names and prints the lines it
 * answers. rattorney never learns what the things are.
 */

/** The plan of the maintenance, as the command prints it. */
interface ReleasePayload {
  mode: "dry-run" | "created"
  releases: {
    command?: string
    tools: Array<{ tool: string; summary: string; due: boolean }>
    planned: Array<{ tool: string; title: string }>
    created: Array<{ tool: string; id: string }>
  }
}

test("the release status of a repository comes from the command that the repository names", async (t) => {
  const fixture = makeReleaseWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))

  // A repository that names no command has no release status.
  assert.equal(readReleaseStatusConfig(fixture.workspace), undefined)

  nameStatusCommand(fixture.workspace)
  const config = readReleaseStatusConfig(fixture.workspace)
  assert.ok(config)
  assert.equal(config.command, "node release-status.mjs")
  assert.equal(config.project, "demo")
  assert.equal(config.source, join(fixture.workspace, ".rattorney", "release.json"))

  // A file that is not the configuration of a release status is a refusal that names the value.
  writeFileSync(join(fixture.workspace, ".rattorney", "release.json"), '{"status":{"kind":"npm"}}', "utf8")
  assert.throws(() => readReleaseStatusConfig(fixture.workspace), ReleaseStatusConfigError)
})

test("an answer of the release status that does not parse is a refusal that names the value", () => {
  const status = parseReleaseStatus(JSON.stringify(ANSWER), "the file of the fixture")
  assert.equal(status.tools.length, 1)
  assert.equal(status.tools[0].tool, "demo-tool")
  assert.equal(status.tools[0].task?.title, "release demo-tool")
  assert.deepEqual(releaseStatusLines(status), ["demo-tool: an unreleased FEAT commit"])

  assert.throws(() => parseReleaseStatus("not json", "the file of the fixture"), ReleaseStatusConfigError)
  assert.throws(() => parseReleaseStatus('{"tools":{}}', "the file of the fixture"), ReleaseStatusConfigError)
  assert.throws(
    () => parseReleaseStatus('{"tools":[{"summary":"a summary"}]}', "the file of the fixture"),
    ReleaseStatusConfigError,
  )
})

test("a project that holds an open task with the title holds the title", () => {
  const tasks = [
    { id: "t1", project: "demo", title: "release demo-tool", status: "open" },
    { id: "t2", project: "demo", title: "release demo-tool", status: "closed" },
    { id: "t3", project: "other", title: "release demo-tool", status: "open" },
  ] as unknown as readonly Task[]
  assert.equal(holdsOpenTask(tasks, "demo", "release demo-tool"), true)
  assert.equal(holdsOpenTask(tasks, "other", "release demo-tool"), true)
  assert.equal(holdsOpenTask(tasks, "demo", "release other-tool"), false)
})

test("the maintenance command creates the release task once and creates none while it is open", async (t) => {
  const fixture = makeReleaseWorkspace()
  t.after(() => rmSync(dirname(fixture.workspace), { recursive: true, force: true }))
  nameStatusCommand(fixture.workspace)

  // The dry run names the task of the release and writes nothing.
  const dry = await runReleaseCli(fixture, ["task", "maintenance"])
  assert.equal(dry.status, 0, dry.stderr)
  const plan = parseMarkedJson(dry.stdout) as ReleasePayload
  assert.equal(plan.mode, "dry-run")
  assert.equal(plan.releases.command, "node release-status.mjs")
  assert.equal(plan.releases.tools.length, 1)
  assert.equal(plan.releases.tools[0].tool, "demo-tool")
  assert.equal(plan.releases.tools[0].due, true)
  assert.deepEqual(plan.releases.planned, [{ tool: "demo-tool", title: "release demo-tool" }])
  assert.deepEqual(plan.releases.created, [])

  const created = await runReleaseCli(fixture, ["task", "maintenance", "--create"])
  assert.equal(created.status, 0, created.stderr)
  const createdPlan = parseMarkedJson(created.stdout) as ReleasePayload
  assert.equal(createdPlan.mode, "created")
  assert.equal(createdPlan.releases.created.length, 1)
  assert.equal(createdPlan.releases.created[0].tool, "demo-tool")

  // The second run finds the open release task and creates no second one.
  const again = await runReleaseCli(fixture, ["task", "maintenance", "--create"])
  assert.equal(again.status, 0, again.stderr)
  const secondPlan = parseMarkedJson(again.stdout) as ReleasePayload
  assert.deepEqual(secondPlan.releases.planned, [])
  assert.deepEqual(secondPlan.releases.created, [])
})
}

// --- release-nudge.test.ts ---
{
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
}
