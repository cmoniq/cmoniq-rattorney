import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { landBranch } from "../src/land/land-branch.js"
import {
  DocumentationConfigError,
  parseDocumentationConfig,
} from "../src/land/land-documentation-config.js"
import { MemoryStore } from "../src/store/memory.js"

/**
 * The warning of a landing about a missing documentation (SRQ-RAT-165).
 *
 * The cases are the ones of the warning about a missing page: a branch changes the
 * behaviour of the product, and the landing names the commits that no documentation commit
 * follows. Every test works in a scratch repository of its own, with a bare repository as the
 * remote and the hooks of the machine turned off in it (`core.hooksPath=/dev/null`).
 */

/** The commit syntax of the fixture: the structured form of the workspace. */
const COMMIT_FORMAT = {
  kinds: ["FEAT", "CHANGE", "FIX", "CLEAN", "QUALITY"],
  projects: ["simon_ide"],
  requireProject: true,
  areas: [{ prefix: "%DOC", name: "documentation", paths: ["docs/**"] }],
}

/** The documentation configuration of the fixture: the kinds that change the behaviour. */
const DOCUMENTATION = {
  kinds: ["FEAT", "CHANGE", "CLEAN", "FIX"],
  prefix: "%DOC",
  paths: ["docs/**"],
}

/** A repository with a remote and a linked worktree. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Build a scratch repository with a remote, a linked worktree and the configuration of the repository. */
function makeFixture(withDocumentation = true): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-documentation-")))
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
  writeFileSync(join(repo, "README.md"), "base\n")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney/commit-format.json"),
    JSON.stringify(COMMIT_FORMAT, null, 2),
  )
  if (withDocumentation) {
    writeFileSync(
      join(repo, ".rattorney/documentation.json"),
      JSON.stringify(DOCUMENTATION, null, 2),
    )
  }
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  return { root, repo, worktree, remote }
}

/** Commit a file in the worktree of a fixture, with the subject of the commit. */
function commitInWorktree(fixture: Fixture, file: string, subject: string): string {
  const env = gitEnvironment()
  mkdirSync(dirname(join(fixture.worktree, file)), { recursive: true })
  writeFileSync(join(fixture.worktree, file), `${subject}\n`)
  execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", subject], { cwd: fixture.worktree, env })
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.worktree,
    env,
    encoding: "utf8",
  }).trim()
}

/** The landing of the branch of a fixture, with the warning of the documentation on. */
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

test("the landing warns about a change of behaviour", async () => {
  const fixture = makeFixture()
  commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done")
  commitInWorktree(fixture, "b.txt", "[FIX] <simon_ide> (SRQ-HRN-082): the other work is done")

  const result = await land(fixture)

  assert.equal(result.ok, true, "the branch landed anyway")
  assert.match(result.documentationWarning, /2 commits of simon_ide change behaviour/)
  assert.match(result.documentationWarning, /no %DOC commit names their project/)
  assert.match(result.documentationWarning, /the work is done/)
})

test("the warning names the task of the commits", async () => {
  const fixture = makeFixture()
  commitInWorktree(
    fixture,
    "a.txt",
    "[FEAT] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the work is done",
  )

  const result = await land(fixture)

  assert.equal(result.ok, true, "the branch landed anyway")
  assert.match(result.documentationWarning, /no %DOC commit names their task \{t-3fa9c1\}/)
})

test("the warning asks for a check", async () => {
  const fixture = makeFixture()
  commitInWorktree(fixture, "a.txt", "[CHANGE] <simon_ide> (SRQ-HRN-082): the work is done")

  const result = await land(fixture)

  assert.match(
    result.documentationWarning,
    /Check whether a page of the documentation of simon_ide now describes something that is no longer true/,
  )
  assert.match(result.documentationWarning, /Do not write documentation only to answer this warning/)
})

test("a documentation commit silences the warning of its task", async () => {
  const fixture = makeFixture()
  commitInWorktree(
    fixture,
    "a.txt",
    "[FEAT] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the work is done",
  )
  commitInWorktree(
    fixture,
    "docs/page.md",
    "%DOC --- [CHANGE] <simon_ide> (SRQ-HRN-082) {t-3fa9c1}: the page describes the work",
  )

  const result = await land(fixture)

  assert.equal(result.ok, true, "the branch landed anyway")
  assert.equal(result.documentationWarning, "", "the warning is not there")
})

test("a kind that keeps the behaviour raises no warning", async () => {
  const fixture = makeFixture()
  commitInWorktree(fixture, "a.txt", "[QUALITY] <simon_ide> (SRQ-HRN-082): the work is done")

  const result = await land(fixture)

  assert.equal(result.ok, true, "the branch landed anyway")
  assert.equal(result.documentationWarning, "", "the warning is not there")
})

test("the warning is off while the feature is off", async () => {
  const fixture = makeFixture()
  commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done")

  const result = await land(fixture, { documentationWarningEnabled: false })

  assert.equal(result.ok, true, "the branch landed anyway")
  assert.equal(result.documentationWarning, "", "the warning is not there")
})

test("a repository without a documentation configuration has no warning", async () => {
  const fixture = makeFixture(false)
  commitInWorktree(fixture, "a.txt", "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done")

  const result = await land(fixture)

  assert.equal(result.ok, true, "the branch landed anyway")
  assert.equal(result.documentationWarning, "", "the warning is not there")
})

/** Turn the features of the repository on, the way a user turns them on. */
function enableFeatures(fixture: Fixture): void {
  const env = gitEnvironment()
  for (const feature of ["commitGate", "commitFormat", "documentationWarning"]) {
    execFileSync("git", ["config", `rattorney.${feature}`, "true"], {
      cwd: fixture.repo,
      env,
    })
  }
}

test("the command line names the commits that need a documentation", async () => {
  const fixture = makeFixture()
  enableFeatures(fixture)
  const sha = commitInWorktree(
    fixture,
    "a.txt",
    "[FEAT] <simon_ide> (SRQ-HRN-082): the work is done",
  )
  const store = new MemoryStore()
  await gitRecordApprovedCommit(store, fixture.worktree, { sha, requestId: "req-1" })

  const before = process.cwd()
  process.chdir(fixture.worktree)
  const capture = captureStreams()
  let code = 0
  try {
    code = await runCli(["land", "--local"], store)
  } finally {
    capture.restore()
    process.chdir(before)
  }
  const output = capture.stdout.join("\n")

  assert.equal(code, 0, "the branch landed anyway")
  assert.match(output, /WARNING/, "the warning is there")
  assert.match(output, /1 commit of simon_ide changes behaviour/)
  assert.match(output, /no %DOC commit names their project/)
  assert.match(output, /the work is done/)
})

test("the documentation configuration names the kinds, the prefix and the paths", () => {
  const parsed = parseDocumentationConfig(DOCUMENTATION, "documentation.json")
  assert.deepEqual(parsed.kinds, ["FEAT", "CHANGE", "CLEAN", "FIX"])
  assert.equal(parsed.prefix, "%DOC")
  assert.deepEqual(parsed.paths, ["docs/**"])
})

test("a documentation configuration without kinds, prefix or paths is refused", () => {
  assert.throws(
    () => parseDocumentationConfig({ prefix: "%DOC", paths: ["docs/**"] }, "documentation.json"),
    DocumentationConfigError,
  )
  assert.throws(
    () => parseDocumentationConfig({ kinds: ["FEAT"], paths: ["docs/**"] }, "documentation.json"),
    DocumentationConfigError,
  )
  assert.throws(
    () => parseDocumentationConfig({ kinds: ["FEAT"], prefix: "%DOC" }, "documentation.json"),
    DocumentationConfigError,
  )
})
