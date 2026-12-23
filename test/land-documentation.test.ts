import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { RequestContractEngine } from "../src/core/engine.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { validateAndApproveRequest } from "../src/hooks/validate-and-approve.js"
import { landBranch } from "../src/land/land-branch.js"
import {
  DocumentationConfigError,
  parseDocumentationConfig,
} from "../src/land/land-documentation-config.js"
import {
  findOwningRizzdeckDir,
  findUntouchedRizzdecks,
  isRizzdeckRelevantSourcePath,
} from "../src/land/land-rizzdeck.js"
import { MemoryStore } from "../src/store/memory.js"
import { captureStreams } from "./cli-capture.js"

/**
 * Proves SRQ-RAT-165: landing documentation warnings (%DOC) and untouched rizzdeck sync warnings.
 */

const COMMIT_FORMAT = {
  kinds: ["FEAT", "CHANGE", "FIX", "CLEAN", "QUALITY"],
  projects: ["simon_ide", "demo_tool"],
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

function makeFixture(t: test.TestContext, opts: { withDocumentation?: boolean; withRizzdecks?: boolean } = {}): Fixture {
  const { withDocumentation = true, withRizzdecks = false } = opts
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-documentation-")))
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
  git(["config", "user.email", "documentation@test"])
  git(["config", "user.name", "Documentation Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeRel(repo, "README.md", "base\n")
  writeRel(repo, ".rattorney/commit-format.json", JSON.stringify(COMMIT_FORMAT, null, 2))
  if (withDocumentation) {
    writeRel(repo, ".rattorney/documentation.json", JSON.stringify(DOCUMENTATION, null, 2))
  }
  if (withRizzdecks) {
    writeRel(repo, "tools/with-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"with-deck","skills":[]}\n')
    writeRel(repo, "tools/with-deck/skills/use-with-deck/SKILL.md", "# skill\n")
    writeRel(repo, "tools/with-deck/src/cli.ts", "export const v = 1\n")
    writeRel(repo, "tools/dynamic-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"dynamic-deck","skills":[]}\n')
    writeRel(repo, "tools/dynamic-deck/src/cli.ts", "export const v = 1\n")
    writeRel(repo, "tools/no-deck/src/cli.ts", "export const v = 1\n")
  }
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])
  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  return { root, repo, worktree, remote }
}

function commitInWorktree(fixture: Fixture, file: string, subject: string, content = `${subject}\n`): string {
  const env = gitEnvironment()
  writeRel(fixture.worktree, file, content)
  execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", subject], { cwd: fixture.worktree, env })
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.worktree, env, encoding: "utf8" }).trim()
}

async function land(
  fixture: Fixture,
  overrides: Partial<Parameters<typeof landBranch>[0]> = {},
): Promise<Awaited<ReturnType<typeof landBranch>>> {
  return landBranch({
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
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
    stamp: "2026-01-01",
    ...overrides,
  })
}

test("documentation config parsing, rizzdeck path filters, and untouched-rizzdeck detection work without git", (t) => {
  const parsed = parseDocumentationConfig(DOCUMENTATION, "documentation.json")
  assert.deepEqual(parsed.kinds, ["FEAT", "CHANGE", "CLEAN", "FIX"])
  assert.equal(parsed.prefix, "%DOC")
  assert.deepEqual(parsed.paths, ["docs/**", "**/README.md"])

  assert.throws(() => parseDocumentationConfig({ prefix: "%DOC", paths: ["docs/**"] }, "documentation.json"), DocumentationConfigError)
  assert.throws(() => parseDocumentationConfig({ kinds: ["FEAT"], paths: ["docs/**"] }, "documentation.json"), DocumentationConfigError)
  assert.throws(() => parseDocumentationConfig({ kinds: ["FEAT"], prefix: "%DOC" }, "documentation.json"), DocumentationConfigError)

  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/src/cli.ts"), true)
  assert.equal(isRizzdeckRelevantSourcePath("tools/with-deck/config/defaults.json"), true)
  for (const ignored of [
    "tools/with-deck/test/cli.test.ts",
    "tools/with-deck/src/cli.test.ts",
    "tools/with-deck/docs/reference.md",
    "tools/with-deck/README.md",
    "tools/with-deck/rizzdeck/slices/a.md",
    "tools/with-deck/skills/a/SKILL.md",
    "tools/with-deck/.specify/srq.md",
  ]) {
    assert.equal(isRizzdeckRelevantSourcePath(ignored), false, ignored)
  }

  const root = mkdtempSync(join(tmpdir(), "rattorney-rizzdeck-unit-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeRel(root, "tools/with-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"with-deck","skills":[]}\n')
  writeRel(root, "tools/with-deck/skills/use-with-deck/SKILL.md", "# skill\n")
  writeRel(root, "tools/dynamic-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"dynamic-deck","skills":[]}\n')
  writeRel(root, "tools/no-deck/src/cli.ts", "export const v = 1\n")

  assert.equal(findOwningRizzdeckDir(root, "tools/with-deck/src/cli.ts"), "tools/with-deck")
  assert.equal(findOwningRizzdeckDir(root, "tools/no-deck/src/cli.ts"), undefined)

  const untouched = findUntouchedRizzdecks(root, [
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

  assert.deepEqual(
    findUntouchedRizzdecks(root, ["tools/with-deck/src/cli.ts"], ["tools/with-deck/src/cli.ts", "tools/with-deck/rizzdeck/slices/cli.md"]),
    [],
  )
})

test("landing warns on behaviour-changing commits (naming project, task, and check guidance) and CLI prints the warning", async (t) => {
  // Multi-commit with task ID: checks count, task ID, check prompt, and non-obligation guidance.
  {
    const fixture = makeFixture(t)
    commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the work is done")
    commitInWorktree(fixture, "b.txt", "[FIX] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the other work is done")

    const result = await land(fixture)
    assert.equal(result.ok, true, "the branch landed anyway")
    assert.match(result.documentationWarning, /2 commits of simon_ide change behaviour/)
    assert.match(result.documentationWarning, /no %DOC commit names their task \{t-3fa9c1\}/)
    assert.match(result.documentationWarning, /the work is done/)
    assert.match(result.documentationWarning, /Check whether a page of the documentation of simon_ide now describes something that is no longer true/)
    assert.match(result.documentationWarning, /Do not write documentation only to answer this warning/)
  }

  // CLI path without task ID: prints WARNING naming project.
  {
    const fixture = makeFixture(t)
    const env = gitEnvironment()
    for (const feature of ["commitGate", "commitFormat", "documentationWarning"]) {
      execFileSync("git", ["config", `rattorney.${feature}`, "true"], { cwd: fixture.repo, env })
    }
    const sha = commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done")
    const store = new MemoryStore()
    await gitRecordApprovedCommit(store, fixture.worktree, { sha, requestId: "req-1" })

    const before = process.cwd()
    process.chdir(fixture.worktree)
    const capture = captureStreams()
    let code = 0
    try {
      code = await runCli(["land"], store)
    } finally {
      capture.restore()
      process.chdir(before)
    }
    const output = capture.stdout.join("\n")
    assert.equal(code, 0)
    assert.match(output, /WARNING/)
    assert.match(output, /1 commit of simon_ide changes behaviour/)
    assert.match(output, /no %DOC commit names their project/)
    assert.match(output, /the work is done/)
  }
})

test("landing suppresses documentation warnings on %DOC commits, non-behavioural kinds, disabled feature, and missing config", async (t) => {
  // %DOC commit silences warning of its task
  {
    const fixture = makeFixture(t)
    commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the work is done")
    commitInWorktree(fixture, "docs/page.md", "%DOC --- [CHANGE] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the page describes the work")
    const result = await land(fixture)
    assert.equal(result.ok, true)
    assert.equal(result.documentationWarning, "")
  }

  // Non-behavioural kind ([QUALITY]) raises no warning
  {
    const fixture = makeFixture(t)
    commitInWorktree(fixture, "a.txt", "[QUALITY] <simon_ide> (SRQ-HRN-082): the work is done")
    const result = await land(fixture)
    assert.equal(result.ok, true)
    assert.equal(result.documentationWarning, "")
  }

  // Feature off & missing documentation.json raise no warning
  {
    const fixture = makeFixture(t)
    commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done")
    const offRes = await land(fixture, { documentationWarningEnabled: false })
    assert.equal(offRes.ok, true)
    assert.equal(offRes.documentationWarning, "")
  }
  {
    const fixture = makeFixture(t, { withDocumentation: false })
    commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done")
    const noCfg = await land(fixture)
    assert.equal(noCfg.ok, true)
    assert.equal(noCfg.documentationWarning, "")
  }
})

test("validateAndApproveRequest notes untouched rizzdeck, clears once covered, and stays silent without rizzdeck", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-rizzdeck-val-")))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const env = gitEnvironment()
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env })
  execFileSync("git", ["config", "user.email", "rizz@test"], { cwd: repo, env })
  execFileSync("git", ["config", "user.name", "Rizz Test"], { cwd: repo, env })
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: repo, env })
  writeRel(repo, "tools/with-deck/rizzdeck/rizzdeck.json", '{"schemaVersion":1,"tool":"with-deck","skills":[]}\n')
  writeRel(repo, "tools/with-deck/skills/use-with-deck/SKILL.md", "# skill\n")
  writeRel(repo, "tools/with-deck/src/cli.ts", "export const v = 1\n")
  writeRel(repo, "tools/no-deck/src/cli.ts", "export const v = 1\n")
  execFileSync("git", ["add", "-A"], { cwd: repo, env })
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, env })

  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)

  // Project with rizzdeck -> warns before rizzdeck edit, silent after rizzdeck edit.
  writeRel(repo, "tools/with-deck/src/cli.ts", "export const v = 2\n")
  await engine.recordPrompt({ session: "s_with", prompt: "update cli", repo })
  const r1 = (await engine.recordReading({ session: "s_with", requests: [{ "requested-action": "update cli", "expected-result": "updated" }] })).raisedIds![0]!
  await engine.recordWrittenPaths("s_with", ["tools/with-deck/src/cli.ts"])
  const beforeDeck = await validateAndApproveRequest(engine, store, { session: "s_with", requestId: r1, verdict: "completed", evidence: "ok", repoRoot: repo })
  assert.equal(beforeDeck.approved, true)
  assert.match(beforeDeck.approvalNote ?? "", /Rizzdeck check:/)
  assert.match(beforeDeck.approvalNote ?? "", /tools\/with-deck\/rizzdeck\/rizzdeck\.json/)
  assert.match(beforeDeck.approvalNote ?? "", /rizzler compile/)

  writeRel(repo, "tools/with-deck/rizzdeck/slices/cli.md", "updated\n")
  await engine.recordWrittenPaths("s_with", ["tools/with-deck/rizzdeck/slices/cli.md"])
  const afterDeck = await validateAndApproveRequest(engine, store, { session: "s_with", requestId: r1, verdict: "completed", evidence: "ok", repoRoot: repo })
  assert.equal(afterDeck.approved, true)
  assert.doesNotMatch(afterDeck.approvalNote ?? "", /Rizzdeck check:/)

  // Project without rizzdeck -> stays silent.
  writeRel(repo, "tools/no-deck/src/cli.ts", "export const v = 2\n")
  await engine.recordPrompt({ session: "s_no", prompt: "update no-deck", repo })
  const r2 = (await engine.recordReading({ session: "s_no", requests: [{ "requested-action": "update no-deck", "expected-result": "updated" }] })).raisedIds![0]!
  await engine.recordWrittenPaths("s_no", ["tools/no-deck/src/cli.ts"])
  const noDeck = await validateAndApproveRequest(engine, store, { session: "s_no", requestId: r2, verdict: "completed", evidence: "ok", repoRoot: repo })
  assert.equal(noDeck.approved, true)
  assert.doesNotMatch(noDeck.approvalNote ?? "", /Rizzdeck check:/)
})

test("rattorney land warns on untouched rizzdeck despite %DOC and stays silent once rizzdeck is updated", async (t) => {
  // Untouched rizzdeck still warns even when %DOC silences %DOC warning
  {
    const fixture = makeFixture(t, { withRizzdecks: true })
    commitInWorktree(fixture, "tools/with-deck/src/cli.ts", "[FEAT] <demo_tool> (SRQ-RAT-165): add flag", "export const v = 2\n")
    commitInWorktree(fixture, "tools/with-deck/README.md", "%DOC --- [CHANGE] <demo_tool> (SRQ-RAT-165): document flag", "# updated\n")
    const result = await land(fixture)
    assert.equal(result.ok, true)
    assert.doesNotMatch(result.documentationWarning, /no %DOC commit/)
    assert.match(result.documentationWarning, /tools\/with-deck\/rizzdeck\/rizzdeck\.json/)
    assert.match(result.documentationWarning, /rizzler compile/)
    assert.match(result.documentationWarning, /Do not edit the rizzdeck only to answer this warning/)
  }

  // Updating rizzdeck/ silences warning
  {
    const fixture = makeFixture(t, { withRizzdecks: true })
    commitInWorktree(fixture, "tools/with-deck/src/cli.ts", "[FEAT] <demo_tool> (SRQ-RAT-165): add flag", "export const v = 2\n")
    commitInWorktree(fixture, "tools/with-deck/rizzdeck/slices/cli.md", "[CHANGE] <demo_tool> (SRQ-RAT-165): update rizzdeck", "flag documented\n")
    commitInWorktree(fixture, "tools/with-deck/README.md", "%DOC --- [CHANGE] <demo_tool> (SRQ-RAT-165): document flag", "# updated\n")
    const result = await land(fixture)
    assert.equal(result.ok, true)
    assert.equal(result.documentationWarning, "")
  }
})
