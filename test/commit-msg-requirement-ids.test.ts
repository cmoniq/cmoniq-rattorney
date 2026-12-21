import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig, runCommitMsgHook, saveConfig } from "../src/index.js"
import { git, initScratchRepo } from "./cli-helpers.js"

/**
 * Proves TST-RAT-180: the commit-msg gate of rattorney refuses a commit that leaves one id on two
 * requirements, as the commit gate of the workspace does (SRQ-HRN-114). The Python gate of the
 * workspace (`commit_header.py`, `check_commit_msg.py`) is the reference of the port.
 */

/** The environment of the test: a configuration of its own, so the machine stays untouched. */
function setupEnv(t: test.TestContext): { env: NodeJS.ProcessEnv } {
  const configDir = mkdtempSync(join(tmpdir(), "rattorney-reqid-cfg-"))
  const prev = process.env.RATTORNEY_CONFIG_DIR
  process.env.RATTORNEY_CONFIG_DIR = configDir
  t.after(() => {
    if (prev === undefined) delete process.env.RATTORNEY_CONFIG_DIR
    else process.env.RATTORNEY_CONFIG_DIR = prev
    rmSync(configDir, { recursive: true, force: true })
  })
  return { env: { ...process.env, RATTORNEY_CONFIG_DIR: configDir } }
}

/** A scratch repository with the requirement and the documentation areas of a workspace. */
function setupRepo(t: test.TestContext): string {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(join(repo, ".reqcoon"), { recursive: true })
  writeFileSync(
    join(repo, ".reqcoon", "workspace.json"),
    `${JSON.stringify(
      {
        workspace: { projects: ["demo"] },
        commit_areas: {
          requirement: ["**/.specify/**", ".reqcoon/**"],
          documentation: ["docs/**/*.md", "**/README.md"],
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )
  mkdirSync(join(repo, ".specify"), { recursive: true })
  return repo
}

function writeMessage(repo: string, text: string): string {
  const file = join(repo, ".git", "TEST_COMMIT_MSG")
  writeFileSync(file, `${text}\n`, "utf8")
  return file
}

/** The header of a commit that changes requirement text. */
const REQUIREMENT_COMMIT = "%REQ --- [FEAT] <demo> (SRQ-DEM-002): change the requirements"

test("TST-RAT-180: one id on two rows of a requirement table is refused", (t) => {
  const { env } = setupEnv(t)
  const repo = setupRepo(t)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  writeFileSync(
    join(repo, ".specify", "req.md"),
    [
      "| ID | Requirement | Verification | State |",
      "| --- | --- | --- | --- |",
      "| SRQ-DEM-001 | the first rule | pending | open |",
      "| SRQ-DEM-001 | the second rule under the same id | pending | open |",
      "",
    ].join("\n"),
    "utf8",
  )
  git(repo, ["add", ".specify/req.md"])

  const refused = runCommitMsgHook(repo, { messageFile: writeMessage(repo, REQUIREMENT_COMMIT), env })
  assert.equal(refused.exitCode, 1)
  assert.match(refused.stderr ?? "", /one id names two requirements/)
  assert.match(refused.stderr ?? "", /SRQ-DEM-001/)
  assert.match(refused.stderr ?? "", /lines 3, 4/)
  assert.match(refused.stderr ?? "", /the next free id is SRQ-DEM-002/)
})

test("TST-RAT-180: one id on two use cases is refused", (t) => {
  const { env } = setupEnv(t)
  const repo = setupRepo(t)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  writeFileSync(
    join(repo, ".specify", "req.md"),
    ["## UC-RAT-005 — the first use case", "", "## UC-RAT-005 — the second use case", ""].join("\n"),
    "utf8",
  )
  git(repo, ["add", ".specify/req.md"])

  const refused = runCommitMsgHook(repo, { messageFile: writeMessage(repo, REQUIREMENT_COMMIT), env })
  assert.equal(refused.exitCode, 1)
  assert.match(refused.stderr ?? "", /one id names two requirements/)
  assert.match(refused.stderr ?? "", /UC-RAT-005/)
})

test("TST-RAT-180: a heading that groups use cases and a table of names are accepted", (t) => {
  const { env } = setupEnv(t)
  const repo = setupRepo(t)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  writeFileSync(
    join(repo, ".specify", "req.md"),
    [
      "## UC-RAT-005 and UC-RAT-006 — the use cases of the gate",
      "",
      "| Name | State |",
      "| --- | --- |",
      "| alpha | open |",
      "| alpha | open |",
      "",
    ].join("\n"),
    "utf8",
  )
  git(repo, ["add", ".specify/req.md"])

  assert.equal(runCommitMsgHook(repo, { messageFile: writeMessage(repo, REQUIREMENT_COMMIT), env }).exitCode, 0)
})

test("TST-RAT-180: the commit that renumbers a duplicate is accepted", (t) => {
  const { env } = setupEnv(t)
  const repo = setupRepo(t)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  // The duplicate is already committed - it got past the gate of an earlier commit.
  writeFileSync(
    join(repo, ".specify", "req.md"),
    [
      "| ID | Requirement | Verification | State |",
      "| --- | --- | --- | --- |",
      "| SRQ-DEM-001 | the first rule | pending | open |",
      "| SRQ-DEM-001 | the second rule under the same id | verified | closed |",
      "",
    ].join("\n"),
    "utf8",
  )
  git(repo, ["add", ".specify/req.md"])
  git(repo, ["commit", "-m", "seed the duplicate"])

  // The commit that gives the second row its own id. The status cells of the row that was
  // duplicated change with it - the gate must not read that as a changed status cell.
  writeFileSync(
    join(repo, ".specify", "req.md"),
    [
      "| ID | Requirement | Verification | State |",
      "| --- | --- | --- | --- |",
      "| SRQ-DEM-001 | the first rule | pending | open |",
      "| SRQ-DEM-002 | the second rule under the same id | verified | closed |",
      "",
    ].join("\n"),
    "utf8",
  )
  git(repo, ["add", ".specify/req.md"])

  const accepted = runCommitMsgHook(repo, { messageFile: writeMessage(repo, REQUIREMENT_COMMIT), env })
  assert.equal(accepted.exitCode, 0, accepted.stderr ?? "")
})

test("TST-RAT-180: the landing refuses a commit that leaves one id on two requirements", (t) => {
  const { env } = setupEnv(t)
  const repo = setupRepo(t)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  writeFileSync(
    join(repo, ".specify", "req.md"),
    [
      "| ID | Requirement | Verification | State |",
      "| --- | --- | --- | --- |",
      "| SRQ-DEM-001 | the first rule | pending | open |",
      "| SRQ-DEM-001 | the second rule under the same id | pending | open |",
      "",
    ].join("\n"),
    "utf8",
  )
  git(repo, ["add", ".specify/req.md"])
  git(repo, ["commit", "-m", REQUIREMENT_COMMIT])
  const sha = git(repo, ["rev-parse", "HEAD"]).trim()

  // The landing reads the header of the commit through the same check.
  const refused = runCommitMsgHook(repo, { commitSha: sha, env })
  assert.equal(refused.exitCode, 1)
  assert.match(refused.stderr ?? "", /one id names two requirements/)
  assert.match(refused.stderr ?? "", /SRQ-DEM-001/)
})
