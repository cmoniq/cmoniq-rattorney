import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { RequestContractEngine } from "../src/core/engine.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { validateAndApproveRequest } from "../src/hooks/validate-and-approve.js"
import { landBranch } from "../src/land/land-branch.js"
import {
  findOwningRizzdeckDir,
  findUntouchedRizzdecks,
  isRizzdeckRelevantSourcePath,
} from "../src/land/land-rizzdeck.js"
import { MemoryStore } from "../src/store/memory.js"

const COMMIT_FORMAT = {
  kinds: ["FEAT", "CHANGE", "FIX", "CLEAN", "QUALITY"],
  projects: ["demo_tool"],
  requireProject: true,
  areas: [{ prefix: "%DOC", name: "documentation", paths: ["docs/**", "**/README.md"] }],
}

const DOCUMENTATION = {
  kinds: ["FEAT", "CHANGE", "CLEAN", "FIX"],
  prefix: "%DOC",
  paths: ["docs/**", "**/README.md"],
}

interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

function writeRel(base: string, relPath: string, content: string): void {
  const abs = join(base, relPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, "utf8")
}

function makeFixture(t: test.TestContext): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-rizzdeck-sync-")))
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
  git(["config", "user.email", "rizzdeck@test"])
  git(["config", "user.name", "Rizzdeck Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])

  writeRel(repo, ".rattorney/commit-format.json", JSON.stringify(COMMIT_FORMAT, null, 2))
  writeRel(repo, ".rattorney/documentation.json", JSON.stringify(DOCUMENTATION, null, 2))
  writeRel(repo, "tools/with-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"with-deck","skills":[]}\n')
  writeRel(repo, "tools/with-deck/skills/use-with-deck/SKILL.md", "# skill\n")
  writeRel(repo, "tools/with-deck/src/cli.ts", "export const v = 1\n")
  writeRel(repo, "tools/dynamic-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"dynamic-deck","skills":[]}\n')
  writeRel(repo, "tools/dynamic-deck/src/cli.ts", "export const v = 1\n")
  writeRel(repo, "tools/no-deck/src/cli.ts", "export const v = 1\n")

  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])
  git(["worktree", "add", "-q", "-b", "session/rizzdeck-test", worktree])
  return { root, repo, worktree, remote }
}

function commitInWorktree(fixture: Fixture, relPath: string, content: string, subject: string): string {
  const env = gitEnvironment()
  writeRel(fixture.worktree, relPath, content)
  execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", subject], { cwd: fixture.worktree, env })
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.worktree,
    env,
    encoding: "utf8",
  }).trim()
}

async function land(fixture: Fixture) {
  return landBranch({
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "session/rizzdeck-test",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: false,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: true,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-12-22",
  })
}

test("isRizzdeckRelevantSourcePath filters tests, docs, specs, and deck outputs", () => {
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/src/cli.ts"), true)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/config/defaults.json"), true)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/test/cli.test.ts"), false)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/src/cli.test.ts"), false)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/docs/reference.md"), false)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/README.md"), false)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/rizzdeck/slices/a.md"), false)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/skills/a/SKILL.md"), false)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/.specify/srq.md"), false)
})

test("findUntouchedRizzdecks detects projects with rizzdeck.json and ignores projects without one", (t) => {
  const fixture = makeFixture(t)
  assert.equal(findOwningRizzdeckDir(fixture.worktree, "tools/with-deck/src/cli.ts"), "tools/with-deck")
  assert.equal(findOwningRizzdeckDir(fixture.worktree, "tools/no-deck/src/cli.ts"), undefined)

  const untouched = findUntouchedRizzdecks(fixture.worktree, [
    "tools/with-deck/src/cli.ts",
    "tools/dynamic-deck/src/cli.ts",
    "tools/no-deck/src/cli.ts",
    "tools/with-deck/test/cli.test.ts",
  ])
  assert.equal(untouched.length, 2)
  assert.equal(untouched[0]?.projectDir, "tools/dynamic-deck")
  assert.equal(untouched[0]?.hasCommittedOutputs, false)
  assert.equal(untouched[1]?.projectDir, "tools/with-deck")
  assert.equal(untouched[1]?.hasCommittedOutputs, true)

  const covered = findUntouchedRizzdecks(
    fixture.worktree,
    ["tools/with-deck/src/cli.ts"],
    ["tools/with-deck/src/cli.ts", "tools/with-deck/rizzdeck/slices/cli.md"],
  )
  assert.deepEqual(covered, [])
})

test("validateAndApproveRequest notes untouched project rizzdeck before commit and stays silent once covered", async (t) => {
  const fixture = makeFixture(t)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "s_rizzdeck_val"

  writeRel(fixture.worktree, "tools/with-deck/src/cli.ts", "export const v = 2\n")
  await engine.recordPrompt({ session, prompt: "update cli", repo: fixture.worktree })
  const reading = await engine.recordReading({
    session,
    requests: [{ "requested-action": "update cli", "expected-result": "cli updated" }],
  })
  const reqId = reading.raisedIds![0]!
  await engine.recordWrittenPaths(session, ["tools/with-deck/src/cli.ts"])

  const beforeDeck = await validateAndApproveRequest(engine, store, {
    session,
    requestId: reqId,
    verdict: "completed",
    evidence: "tests passed",
    repoRoot: fixture.worktree,
  })
  assert.equal(beforeDeck.approved, true)
  assert.match(beforeDeck.approvalNote ?? "", /Rizzdeck check:/)
  assert.match(beforeDeck.approvalNote ?? "", /tools\/with-deck\/rizzdeck\/rizzdeck\.json/)
  assert.match(beforeDeck.approvalNote ?? "", /rizzler compile/)

  // Once a rizzdeck file is included in the validated paths, the note disappears.
  writeRel(fixture.worktree, "tools/with-deck/rizzdeck/slices/cli.md", "updated\n")
  await engine.recordWrittenPaths(session, ["tools/with-deck/rizzdeck/slices/cli.md"])
  const afterDeck = await validateAndApproveRequest(engine, store, {
    session,
    requestId: reqId,
    verdict: "completed",
    evidence: "rizzdeck updated",
    repoRoot: fixture.worktree,
  })
  assert.equal(afterDeck.approved, true)
  assert.doesNotMatch(afterDeck.approvalNote ?? "", /Rizzdeck check:/)
})

test("validateAndApproveRequest stays silent for projects without a rizzdeck", async (t) => {
  const fixture = makeFixture(t)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "s_no_deck"

  writeRel(fixture.worktree, "tools/no-deck/src/cli.ts", "export const v = 2\n")
  await engine.recordPrompt({ session, prompt: "update no-deck", repo: fixture.worktree })
  const reading = await engine.recordReading({
    session,
    requests: [{ "requested-action": "update no-deck", "expected-result": "updated" }],
  })
  await engine.recordWrittenPaths(session, ["tools/no-deck/src/cli.ts"])

  const res = await validateAndApproveRequest(engine, store, {
    session,
    requestId: reading.raisedIds![0]!,
    verdict: "completed",
    evidence: "tests passed",
    repoRoot: fixture.worktree,
  })
  assert.equal(res.approved, true)
  assert.doesNotMatch(res.approvalNote ?? "", /Rizzdeck check:/)
})

test("rattorney land warns about an untouched project rizzdeck even when a %DOC commit silences the %DOC warning", async (t) => {
  const fixture = makeFixture(t)
  commitInWorktree(
    fixture,
    "tools/with-deck/src/cli.ts",
    "export const v = 2\n",
    "[FEAT] <demo_tool> (SRQ-RAT-165): add flag",
  )
  commitInWorktree(
    fixture,
    "tools/with-deck/README.md",
    "# updated\n",
    "%DOC --- [CHANGE] <demo_tool> (SRQ-RAT-165): document flag",
  )

  const result = await land(fixture)
  assert.equal(result.ok, true, "landing still succeeds")
  assert.doesNotMatch(result.documentationWarning, /no %DOC commit/)
  assert.match(result.documentationWarning, /tools\/with-deck\/rizzdeck\/rizzdeck\.json/)
  assert.match(result.documentationWarning, /rizzler compile/)
  assert.match(result.documentationWarning, /Do not edit the rizzdeck only to answer this warning/)
})

test("rattorney land emits no rizzdeck warning when a commit in the landing updates rizzdeck/", async (t) => {
  const fixture = makeFixture(t)
  commitInWorktree(
    fixture,
    "tools/with-deck/src/cli.ts",
    "export const v = 2\n",
    "[FEAT] <demo_tool> (SRQ-RAT-165): add flag",
  )
  commitInWorktree(
    fixture,
    "tools/with-deck/rizzdeck/slices/cli.md",
    "flag documented\n",
    "[CHANGE] <demo_tool> (SRQ-RAT-165): update rizzdeck for flag",
  )
  commitInWorktree(
    fixture,
    "tools/with-deck/README.md",
    "# updated\n",
    "%DOC --- [CHANGE] <demo_tool> (SRQ-RAT-165): document flag",
  )

  const result = await land(fixture)
  assert.equal(result.ok, true)
  assert.equal(result.documentationWarning, "")
})
