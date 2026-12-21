import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli/main.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { captureStreams } from "./cli-capture.js"

/**
 * Proves SRQ-RAT-169 — the listing of the linked worktrees of a repository.
 *
 * Every test works in a scratch repository of its own: the hooks of this machine are turned off
 * in it (`core.hooksPath=/dev/null`), so nothing outside the scratch directory is touched.
 */

/** A scratch repository with a base branch. */
interface Fixture {
  /** The directory the fixture lives in. */
  readonly root: string
  /** The primary checkout of the fixture. */
  readonly repo: string
  /** The git of the fixture. */
  git(args: string[], cwd?: string): string
}

/** The state of one worktree, as the listing names it. */
interface ListedWorktree {
  readonly path: string
  readonly branch: string
  readonly session: string
  readonly dirty: boolean
  readonly commitsAhead: number
}

/** Build a scratch repository with a base branch `main` and one commit on it. */
function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-worktree-list-")))
  const env = gitEnvironment()
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "worktree@test"])
  git(["config", "user.name", "Worktree Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  return { root, repo, git }
}

/** Run the command line in a directory and keep what it wrote to the streams. */
async function cli(
  cwd: string,
  argv: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const before = process.cwd()
  process.chdir(cwd)
  const capture = captureStreams()
  try {
    const code = await runCli([...argv])
    return { code, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") }
  } finally {
    capture.restore()
    process.chdir(before)
  }
}

/** The listing of a repository, read from the answer of the command line. */
async function listOf(
  repo: string,
  argv: readonly string[] = ["worktree", "list", "--json"],
): Promise<{ base: string; worktrees: ListedWorktree[] }> {
  const { code, stdout } = await cli(repo, argv)
  assert.equal(code, 0)
  return JSON.parse(stdout) as { base: string; worktrees: ListedWorktree[] }
}

test("the listing names every linked worktree with its session, its work and its commits", async () => {
  const fixture = makeFixture()
  const clean = join(fixture.root, "clean")
  const dirty = join(fixture.root, "dirty")
  const ahead = join(fixture.root, "ahead")

  await cli(fixture.repo, ["worktree", "create", "feature/clean", "--path", clean, "--session", "ses_one"])
  await cli(fixture.repo, ["worktree", "create", "feature/dirty", "--path", dirty, "--session", "ses_two"])
  await cli(fixture.repo, ["worktree", "create", "feature/ahead", "--path", ahead, "--session", "ses_two"])

  // The second worktree carries uncommitted work, the third one two commits the base lacks.
  writeFileSync(join(dirty, "wip.txt"), "work in progress\n")
  writeFileSync(join(ahead, "feature.txt"), "the work\n")
  fixture.git(["add", "-A"], ahead)
  fixture.git(["commit", "-q", "-m", "the work"], ahead)
  writeFileSync(join(ahead, "more.txt"), "more work\n")
  fixture.git(["add", "-A"], ahead)
  fixture.git(["commit", "-q", "-m", "more work"], ahead)

  const answer = await listOf(fixture.repo)
  assert.equal(answer.base, "main")
  assert.equal(answer.worktrees.length, 3)
  const byPath = new Map(answer.worktrees.map((entry) => [entry.path, entry]))
  assert.deepEqual(byPath.get(clean), {
    path: clean,
    branch: "feature/clean",
    session: "ses_one",
    dirty: false,
    commitsAhead: 0,
  })
  assert.deepEqual(byPath.get(dirty), {
    path: dirty,
    branch: "feature/dirty",
    session: "ses_two",
    dirty: true,
    commitsAhead: 0,
  })
  assert.deepEqual(byPath.get(ahead), {
    path: ahead,
    branch: "feature/ahead",
    session: "ses_two",
    dirty: false,
    commitsAhead: 2,
  })
})

test("the listing counts the commits against the base branch the caller names", async () => {
  const fixture = makeFixture()
  const ahead = join(fixture.root, "ahead")
  await cli(fixture.repo, ["worktree", "create", "feature/ahead", "--path", ahead, "--session", "ses_one"])
  writeFileSync(join(ahead, "feature.txt"), "the work\n")
  fixture.git(["add", "-A"], ahead)
  fixture.git(["commit", "-q", "-m", "the work"], ahead)

  const answer = await listOf(fixture.repo, ["worktree", "list", "--base", "main", "--json"])
  assert.equal(answer.base, "main")
  assert.equal(answer.worktrees[0].commitsAhead, 1)
})

test("the listing names the session of the environment when no session is given", async () => {
  const fixture = makeFixture()
  const worktree = join(fixture.root, "wt")
  process.env.RATTORNEY_SESSION_ID = "ses_from_env"
  try {
    await cli(fixture.repo, ["worktree", "create", "feature/env", "--path", worktree])
  } finally {
    delete process.env.RATTORNEY_SESSION_ID
  }

  const answer = await listOf(fixture.repo)
  assert.equal(answer.worktrees.length, 1)
  assert.equal(answer.worktrees[0].session, "ses_from_env")
})

test("a worktree that no session created carries no session, and the listing says so", async () => {
  const fixture = makeFixture()
  const worktree = join(fixture.root, "wt")
  fixture.git(["worktree", "add", "-q", "-b", "feature/hand", worktree])

  const answer = await listOf(fixture.repo)
  assert.equal(answer.worktrees.length, 1)
  assert.equal(answer.worktrees[0].session, "")

  const { code, stdout } = await cli(fixture.repo, ["worktree", "list"])
  assert.equal(code, 0)
  assert.match(stdout, /session unknown/)
})

test("the listing refuses a base branch the repository does not hold, and names the branches it holds", async () => {
  const fixture = makeFixture()
  const { code, stderr } = await cli(fixture.repo, ["worktree", "list", "--base", "trunk"])
  assert.equal(code, 1)
  assert.match(stderr, /REFUSED: the base branch trunk is not a branch of the repository\./)
  assert.match(stderr, /The repository .* holds the branch\(es\): main\./)
  assert.match(stderr, /rattorney worktree list --base <branch>/)
})

test("the text of the listing names the worktree, its session and its commits", async () => {
  const fixture = makeFixture()
  const ahead = join(fixture.root, "ahead")
  await cli(fixture.repo, ["worktree", "create", "feature/ahead", "--path", ahead, "--session", "ses_one"])
  writeFileSync(join(ahead, "feature.txt"), "the work\n")
  fixture.git(["add", "-A"], ahead)
  fixture.git(["commit", "-q", "-m", "the work"], ahead)

  const { code, stdout } = await cli(fixture.repo, ["worktree", "list"])
  assert.equal(code, 0)
  assert.match(stdout, new RegExp(`${ahead} — branch feature/ahead — session ses_one — no uncommitted work — 1 commit\\(s\\) ahead of main`))
})
