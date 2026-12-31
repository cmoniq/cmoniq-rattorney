import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isCommitFormatEnabled, loadConfig, MemoryStore, runCli, runCommitMsgHook, saveConfig } from "../src/index.js"
import { git, initScratchRepo } from "./cli-helpers.js"
import { runCliCapture } from "./work-cli-helpers.js"

// --- commit-msg-gate.test.ts (WF-RAT-07) ---
{
/**
 * Proves TST-RAT-149: optional declarative `commit-msg` syntax & bidirectional path-area gate,
 * off by default, inhibited when `commitGate = false`, skipping unconfigured repos, and wired
 * into `rattorney hook install` with real git commits.
 */

/** The entry of the CLI that the test runs - the build the test just made. */
const CLI_ENTRY = join(import.meta.dirname, "..", "src", "cli", "main.js")

/**
 * The environment of the test: a configuration of its own and a home of its own.
 *
 * The hook script runs the `rattorney` of the home directory of the machine, so the test
 * points the home at a temporary directory whose `rattorney` is the build under test: the
 * test proves the build it made, not the binary that happens to be installed on the machine.
 */
function setupEnv(t: test.TestContext): { configDir: string; env: NodeJS.ProcessEnv } {
  const configDir = mkdtempSync(join(tmpdir(), "rattorney-cmsg-cfg-"))
  const home = mkdtempSync(join(tmpdir(), "rattorney-cmsg-home-"))
  mkdirSync(join(home, ".local", "bin"), { recursive: true })
  writeFileSync(
    join(home, ".local", "bin", "rattorney"),
    `#!/usr/bin/env bash\nexec node "${CLI_ENTRY}" "$@"\n`,
    { mode: 0o755 },
  )
  const prev = process.env.RATTORNEY_CONFIG_DIR
  process.env.RATTORNEY_CONFIG_DIR = configDir
  t.after(() => {
    if (prev === undefined) delete process.env.RATTORNEY_CONFIG_DIR
    else process.env.RATTORNEY_CONFIG_DIR = prev
    rmSync(configDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })
  return { configDir, env: { ...process.env, HOME: home, RATTORNEY_CONFIG_DIR: configDir } }
}

function writeMessage(dir: string, text: string): string {
  const file = join(dir, ".git", "TEST_COMMIT_MSG")
  writeFileSync(file, `${text}\n`, "utf8")
  return file
}

function addReqcoonWorkspace(repo: string): void {
  mkdirSync(join(repo, ".reqcoon"), { recursive: true })
  writeFileSync(
    join(repo, ".reqcoon", "workspace.json"),
    `${JSON.stringify(
      {
        workspace: { projects: ["demo", "rattorney"] },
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
}

test("a missing message file is refused with the file that git passes", (t) => {
  const { env } = setupEnv(t)
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  addReqcoonWorkspace(repo)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)
  git(repo, ["config", "--local", "rattorney.commitFormat", "true"])
  const outcome = runCommitMsgHook(repo, { messageFile: "nowhere.txt", env })
  assert.notEqual(outcome.exitCode, 0)
  assert.match(JSON.stringify(outcome), /message file not found: .*COMMIT_EDITMSG/)
})

test("TST-RAT-149: off by default, inhibited when commitGate=false, and skips unconfigured repos", (t) => {
  const { env } = setupEnv(t)
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  addReqcoonWorkspace(repo)

  const msgFile = writeMessage(repo, "freeform message")

  // Default: commitFormat is off -> accepts any message.
  assert.equal(isCommitFormatEnabled(repo, env), false)
  assert.equal(runCommitMsgHook(repo, { messageFile: msgFile, env }).exitCode, 0)

  // Enable commitFormat in user config, but disable commitGate -> inhibited.
  saveConfig({ ...loadConfig(env), features: { commitGate: false, commitFormat: false } }, env)
  git(repo, ["config", "--local", "rattorney.commitFormat", "true"])
  assert.equal(isCommitFormatEnabled(repo, env), false)
  assert.equal(runCommitMsgHook(repo, { messageFile: msgFile, env }).exitCode, 0)

  // Unconfigured repo with commitFormat=true -> skips cleanly without imposing any style.
  const plainRepo = initScratchRepo()
  t.after(() => rmSync(plainRepo, { recursive: true, force: true }))
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)
  const plainMsg = writeMessage(plainRepo, "whatever style this team uses")
  assert.equal(runCommitMsgHook(plainRepo, { messageFile: plainMsg, env }).exitCode, 0)
})

test("TST-RAT-149: bring-your-own regex pattern mode and git-composed message bypasses", (t) => {
  const { env } = setupEnv(t)
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "commit-format.json"),
    JSON.stringify({
      mode: "pattern",
      pattern: "^[A-Z]+-[0-9]+: .+",
      expectedForm: "<TICKET-ID>: <summary>",
      example: "ENG-104: fix login timeout",
      docsReference: "CONTRIBUTING.md#commits",
    }),
    "utf8",
  )
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  assert.equal(runCommitMsgHook(repo, { messageFile: writeMessage(repo, "ENG-104: add tests"), env }).exitCode, 0)

  const bad = runCommitMsgHook(repo, { messageFile: writeMessage(repo, "oops no ticket"), env })
  assert.equal(bad.exitCode, 1)
  assert.match(bad.stderr ?? "", /ENG-104: fix login timeout/)
  assert.match(bad.stderr ?? "", /CONTRIBUTING\.md#commits/)

  // Git-composed messages always bypass.
  for (const auto of ["Merge branch 'feat'", 'Revert "ENG-104: add tests"', "fixup! ENG-104: add tests", "squash! ENG-104: add tests"]) {
    assert.equal(runCommitMsgHook(repo, { messageFile: writeMessage(repo, auto), env }).exitCode, 0)
  }
})

test("TST-RAT-149: structured header pinpoint diagnostics and bidirectional area-prefix enforcement", (t) => {
  const { env } = setupEnv(t)
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  addReqcoonWorkspace(repo)
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)

  // Valid structured headers pass.
  for (const good of [
    "[FEAT] <demo> (SRQ-DEM-001): add feature",
    "[CHANGE!] <rattorney> (UC-RAT-005, SRQ-RAT-149) {t-73d30f}: update hook",
  ]) {
    assert.equal(runCommitMsgHook(repo, { messageFile: writeMessage(repo, good), env }).exitCode, 0)
  }

  // Pinpoint refusals.
  const cases: Array<[string, RegExp]> = [
    ["%NOTE --- [FEAT] <demo> (SRQ-DEM-001): bad prefix", /not a configured commit prefix/],
    ["%REQ--- [FEAT] <demo> (SRQ-DEM-001): bad sep", /exact separator/],
    ["%REQ --- [FEAT!] <demo> (SRQ-DEM-001): breaking prefix", /breaking marker/],
    ["[BOGUS] <demo> (SRQ-DEM-001): bad kind", /not allowed/],
    ["[FEAT] <unknown> (SRQ-DEM-001): unknown project", /not registered/],
    ["[FEAT] <demo>: missing req", /requirement/],
    ["[FEAT] <demo> (SRQ-DEM-001) {t-abc}: short task", /task id/],
    ["[FEAT] <demo> (SRQ-DEM-001): ", /summary/],
  ]
  for (const [subject, pattern] of cases) {
    const res = runCommitMsgHook(repo, { messageFile: writeMessage(repo, subject), env })
    assert.equal(res.exitCode, 1, `expected refusal for: ${subject}`)
    assert.match(res.stderr ?? "", pattern)
  }

  // Bidirectional area rules + neutral table status cells (including escaped pipe) + generated blocks.
  const reqFile = join(repo, ".specify", "req.md")
  const docFile = join(repo, "docs", "guide.md")
  mkdirSync(join(repo, ".specify"), { recursive: true })
  mkdirSync(join(repo, "docs"), { recursive: true })

  const tableBefore = [
    "| ID | Requirement | Verification | State |",
    "| --- | --- | --- | --- |",
    "| SRQ-DEM-001 | accepts a \\| b | pending | open |",
    "",
  ].join("\n")
  const tableStatusAfter = [
    "| ID | Requirement | Verification | State |",
    "| --- | --- | --- | --- |",
    "| SRQ-DEM-001 | accepts a \\| b | test passed | verified |",
    "",
  ].join("\n")
  const tableNewRow = `${tableBefore}| SRQ-DEM-002 | new rule | pending | open |\n`
  const docBefore = "<!-- generated: table -->\nold\n<!-- /generated -->\nhuman text\n"
  const docGenAfter = "<!-- generated: table -->\nnew\n<!-- /generated -->\nhuman text\n"

  writeFileSync(reqFile, tableBefore, "utf8")
  writeFileSync(docFile, docBefore, "utf8")
  git(repo, ["add", ".specify/req.md", "docs/guide.md"])
  git(repo, ["commit", "-m", "seed fixtures"])

  // Unprefixed commit changing requirement text -> refused.
  writeFileSync(reqFile, tableNewRow, "utf8")
  git(repo, ["add", ".specify/req.md"])
  assert.equal(
    runCommitMsgHook(repo, { messageFile: writeMessage(repo, "[FEAT] <demo> (SRQ-DEM-002): add req"), env }).exitCode,
    1,
  )
  // %REQ commit adding a new row with status cells -> accepted.
  assert.equal(
    runCommitMsgHook(repo, { messageFile: writeMessage(repo, "%REQ --- [FEAT] <demo> (SRQ-DEM-002): add req"), env }).exitCode,
    0,
  )

  // Unprefixed commit changing ONLY status cells (with escaped pipe) -> accepted.
  writeFileSync(reqFile, tableStatusAfter, "utf8")
  git(repo, ["add", ".specify/req.md"])
  assert.equal(
    runCommitMsgHook(repo, { messageFile: writeMessage(repo, "[FEAT] <demo> (SRQ-DEM-001): mark verified"), env }).exitCode,
    0,
  )
  // %REQ commit changing status cells of existing row -> refused.
  const reqStatusRefused = runCommitMsgHook(repo, {
    messageFile: writeMessage(repo, "%REQ --- [CHANGE] <demo> (SRQ-DEM-001): flip state"),
    env,
  })
  assert.equal(reqStatusRefused.exitCode, 1)
  assert.match(reqStatusRefused.stderr ?? "", /SRQ-DEM-001/)

  // Unprefixed commit changing ONLY generated block in docs -> accepted.
  git(repo, ["checkout", "--", ".specify/req.md"])
  git(repo, ["reset", "HEAD", ".specify/req.md"])
  writeFileSync(docFile, docGenAfter, "utf8")
  git(repo, ["add", "docs/guide.md"])
  assert.equal(
    runCommitMsgHook(repo, { messageFile: writeMessage(repo, "[CHANGE] <demo> (SRQ-DEM-001): regen block"), env }).exitCode,
    0,
  )

  // Existing commit check (`--commit <sha>`): seed commit had plain subject and touched requirement/doc files.
  const seedSha = git(repo, ["rev-parse", "HEAD"]).trim()
  assert.equal(runCommitMsgHook(repo, { commitSha: seedSha, env }).exitCode, 1)
})

test("TST-RAT-149: E2E rattorney hook install --local --commit-msg enforces real git commit", async (t) => {
  const { env } = setupEnv(t)
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()

  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "commit-format.json"),
    JSON.stringify({ mode: "pattern", pattern: "^JIRA-[0-9]+: .+", example: "JIRA-1: init" }),
    "utf8",
  )

  // 1. Default install (no --commit-msg): commitFormat stays OFF so freeform owner commit succeeds.
  const installDefault = await runCliCapture(["hook", "install", "--local", "--no-seed", "--repo", repo], store)
  assert.equal(installDefault.code, 0)
  assert.match(installDefault.out, /commitFormat=false/)

  writeFileSync(join(repo, "a.txt"), "one\n", "utf8")
  git(repo, ["add", "a.txt"])
  execFileSync("git", ["commit", "-m", "freeform message"], { cwd: repo, env, stdio: "pipe" })

  // 2. Install with --commit-msg: real git commit refuses bad header and accepts matching header.
  const installWithMsg = await runCliCapture(
    ["hook", "install", "--local", "--no-seed", "--commit-msg", "--repo", repo],
    store,
  )
  assert.equal(installWithMsg.code, 0)
  assert.match(installWithMsg.out, /commitFormat=true/)

  writeFileSync(join(repo, "b.txt"), "two\n", "utf8")
  git(repo, ["add", "b.txt"])
  assert.throws(
    () => execFileSync("git", ["commit", "-m", "bad header"], { cwd: repo, env, stdio: "pipe" }),
    /REFUSED by rattorney commit-msg gate/,
  )
  execFileSync("git", ["commit", "-m", "JIRA-42: add b"], { cwd: repo, env, stdio: "pipe" })

  // 3. --no-commit-msg disables it again even if user config has commitFormat=true.
  saveConfig({ ...loadConfig(env), features: { commitGate: true, commitFormat: true } }, env)
  assert.equal(await runCli(["hook", "install", "--local", "--no-seed", "--no-commit-msg", "--repo", repo], store), 0)
  writeFileSync(join(repo, "c.txt"), "three\n", "utf8")
  git(repo, ["add", "c.txt"])
  execFileSync("git", ["commit", "-m", "freeform again"], { cwd: repo, env, stdio: "pipe" })

  // 4. Inhibited: hook install --commit-msg fails when commitGate=false.
  saveConfig({ ...loadConfig(env), features: { commitGate: false, commitFormat: false } }, env)
  const blockedInstall = await runCliCapture(
    ["hook", "install", "--local", "--no-seed", "--commit-msg", "--repo", repo],
    store,
  )
  assert.equal(blockedInstall.code, 1)
  assert.match(blockedInstall.err, /commitGate/)
})
}

// --- commit-msg-requirement-ids.test.ts ---
{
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
}
