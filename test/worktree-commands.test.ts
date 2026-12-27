import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { appendExcludePaths } from "../src/worktree/exclude-paths.js"
import { runCli } from "../src/cli/main.js"
import { bootstrapWorktree } from "../src/worktree/bootstrap-worktree.js"
import { cleanWorktrees } from "../src/worktree/clean-worktrees.js"
import { createWorktree } from "../src/worktree/create-worktree.js"
import { listWorktrees } from "../src/worktree/list-worktrees.js"
import { captureStreams } from "./cli-capture.js"
import { MemoryStore } from "../src/store/memory.js"
import { cloneScratchRepo, createWorktreeTemplate } from "./git-worktree-template.js"

// --- worktree-commands.test.ts ---
{
/**
 * Proves TST-RAT-151, TST-RAT-152 — the system requirements whose proof this suite carries.
 *
 * Every test works in a scratch repository of its own: the hooks of this machine are turned off
 * in it (`core.hooksPath=/dev/null`), so nothing outside the scratch directory is touched.
 */

/** A repository with an include list, a worktree configuration and a linked worktree. */
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
}

const WORKTREE_NORMAL_TEMPLATE = createWorktreeTemplate("rattorney-worktree-", (fixture) =>
  buildWorktreeCommandFixture(fixture.repo, fixture.worktree, false),
)
const WORKTREE_ISOLATED_TEMPLATE = createWorktreeTemplate("rattorney-worktree-iso-", (fixture) =>
  buildWorktreeCommandFixture(fixture.repo, fixture.worktree, true),
)

function buildWorktreeCommandFixture(repo: string, worktree: string, isolated: boolean): void {
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "--template=", "-b", "main"])
  mkdirSync(join(repo, ".git", "info"), { recursive: true })
  writeFileSync(join(repo, ".git", "info", "exclude"), "", "utf8")
  git(["config", "user.email", "worktree@test"])
  git(["config", "user.name", "Worktree Test"])
  git(["config", "core.hooksPath", "/dev/null"])

  writeFileSync(join(repo, ".gitignore"), ".env\nsecrets/\nartifacts/\nshared/\n")
  writeFileSync(join(repo, ".worktreeinclude"), "# the files of the machine\n.env\n\n")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({
      copy_dirs: ["artifacts"],
      link_dirs: ["shared"],
      isolated_branches: isolated ? ["feature/isolated"] : [],
    }),
    "utf8",
  )
  mkdirSync(join(repo, "artifacts"), { recursive: true })
  writeFileSync(join(repo, "artifacts", "build.txt"), "built\n")
  mkdirSync(join(repo, "shared"), { recursive: true })
  writeFileSync(join(repo, "shared", "notes.md"), "notes\n")
  writeFileSync(join(repo, ".env"), "APP_SECRET=1\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])

  git(["worktree", "add", "-q", "-b", isolated ? "feature/isolated" : "feature/x", worktree])
}

/** Build a scratch repository with a linked worktree. */
function makeFixture(isolated = false): Fixture {
  const { root, repo, worktree } = (isolated ? WORKTREE_ISOLATED_TEMPLATE : WORKTREE_NORMAL_TEMPLATE).clone()
  return { root, repo, worktree }
}

/** The exclude file of the repository of a worktree. */
function excludeFileOf(path: string): string {
  return execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
    cwd: path,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

test("the bootstrap copies the files of the include list into the worktree", () => {
  const { repo, worktree } = makeFixture()
  const result = bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: worktree,
    branch: "feature/x",
    excludeFile: excludeFileOf(worktree),
  })

  assert.deepEqual(result.copiedFiles, [".env"])
  assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "APP_SECRET=1\n")
})

test("the bootstrap never overwrites a file the worktree already holds", () => {
  const { repo, worktree } = makeFixture()
  writeFileSync(join(worktree, ".env"), "APP_SECRET=kept\n")
  const result = bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: worktree,
    branch: "feature/x",
    excludeFile: excludeFileOf(worktree),
  })

  assert.deepEqual(result.copiedFiles, [])
  assert.deepEqual(result.skipped, [".env"])
  assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "APP_SECRET=kept\n")
})

test("the bootstrap copies the directories of the configuration and links the linked ones", () => {
  const { repo, worktree } = makeFixture()
  const result = bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: worktree,
    branch: "feature/x",
    excludeFile: excludeFileOf(worktree),
  })

  assert.deepEqual(result.copiedDirs, ["artifacts"])
  assert.equal(readFileSync(join(worktree, "artifacts", "build.txt"), "utf8"), "built\n")
  assert.deepEqual(result.linkedDirs, ["shared"])
  assert.equal(lstatSync(join(worktree, "shared")).isSymbolicLink(), true)
})

test("the bootstrap keeps a relative link of a copied directory relative, so it resolves inside the worktree", () => {
  const { repo, worktree } = makeFixture()
  // npm links a file: dependency relatively; the same path in the worktree is its own package.
  mkdirSync(join(repo, "artifacts", "@scope"), { recursive: true })
  symlinkSync("../../shared", join(repo, "artifacts", "@scope", "package"))
  bootstrapWorktree({ primaryRoot: repo, targetRoot: worktree, branch: "feature/x", excludeFile: excludeFileOf(worktree) })

  assert.equal(readlinkSync(join(worktree, "artifacts", "@scope", "package")), "../../shared")
  assert.equal(realpathSync(join(worktree, "artifacts", "@scope", "package")), realpathSync(join(worktree, "shared")))
})

test("the bootstrap leaves out the secrets of an isolated branch", () => {
  const { repo, worktree } = makeFixture(true)
  const result = bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: worktree,
    branch: "feature/isolated",
    excludeFile: excludeFileOf(worktree),
  })

  assert.equal(result.isolated, true)
  assert.deepEqual(result.copiedFiles, [])
  assert.deepEqual(result.linkedDirs, [])
  assert.equal(existsSync(join(worktree, ".env")), false)
  assert.equal(existsSync(join(worktree, "shared")), false)
  // The generated artifacts belong to every worktree, the isolated ones included.
  assert.deepEqual(result.copiedDirs, ["artifacts"])
})

test("the bootstrap writes the copied and the linked paths into the exclude file", () => {
  const { repo, worktree } = makeFixture()
  bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: worktree,
    branch: "feature/x",
    excludeFile: excludeFileOf(worktree),
  })

  const exclude = readFileSync(excludeFileOf(worktree), "utf8")
  assert.match(exclude, /^\.env$/m)
  assert.match(exclude, /^artifacts$/m)
  assert.match(exclude, /^shared$/m)
})

test("the bootstrap runs twice without changing anything", () => {
  const { repo, worktree } = makeFixture()
  const excludeFile = excludeFileOf(worktree)
  bootstrapWorktree({ primaryRoot: repo, targetRoot: worktree, branch: "feature/x", excludeFile })
  const second = bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: worktree,
    branch: "feature/x",
    excludeFile,
  })

  assert.deepEqual(second.copiedFiles, [])
  assert.deepEqual(second.copiedDirs, [])
  assert.deepEqual(second.linkedDirs, [])
  assert.deepEqual(second.excluded, [])
})

test("the creation of a worktree makes a branch of its own and bootstraps it", () => {
  const { repo, root } = makeFixture()
  const created = createWorktree({ repoRoot: repo, branch: "feature/new", path: join(root, "new") })

  assert.equal(created.path, join(root, "new"))
  assert.equal(
    execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: created.path,
      env: gitEnvironment(),
      encoding: "utf8",
    }).trim(),
    "feature/new",
  )
  const bootstrap = bootstrapWorktree({
    primaryRoot: repo,
    targetRoot: created.path,
    branch: "feature/new",
    excludeFile: excludeFileOf(created.path),
  })
  assert.deepEqual(bootstrap.copiedFiles, [".env"])
})

test("the path of a worktree that nobody named is derived from the repository", () => {
  const { repo } = makeFixture()
  const entries = listWorktrees(repo)
  const primary = entries.find((entry) => entry.primary)
  assert.equal(primary?.path, repo)
  assert.equal(entries.length, 2)
})

test("the clean of the worktrees lists the landed ones and removes nothing", () => {
  const { repo, worktree } = makeFixture()
  execFileSync("git", ["update-ref", "refs/landed/feature/x/2026-01-01", "HEAD"], {
    cwd: repo,
    env: gitEnvironment(),
  })
  const result = cleanWorktrees({ repoRoot: repo, apply: false, isClaimed: () => false })

  assert.equal(result.removed.length, 0)
  const entry = result.entries.find((candidate) => candidate.path === worktree)
  assert.equal(entry?.removed, false)
  assert.equal(entry?.reason, "")
  assert.equal(existsSync(worktree), true)
})

test("the clean of the worktrees keeps a worktree that a task claims", () => {
  const { repo, worktree } = makeFixture()
  execFileSync("git", ["update-ref", "refs/landed/feature/x/2026-01-01", "HEAD"], {
    cwd: repo,
    env: gitEnvironment(),
  })
  const result = cleanWorktrees({ repoRoot: repo, apply: true, isClaimed: (path) => path === worktree })

  const entry = result.entries.find((candidate) => candidate.path === worktree)
  assert.equal(entry?.removed, false)
  assert.match(entry?.reason ?? "", /claims/)
  assert.equal(existsSync(worktree), true)
})

test("the clean of the worktrees removes a landed worktree that nobody claims", () => {
  const { repo, worktree } = makeFixture()
  execFileSync("git", ["update-ref", "refs/landed/feature/x/2026-01-01", "HEAD"], {
    cwd: repo,
    env: gitEnvironment(),
  })
  const result = cleanWorktrees({ repoRoot: repo, apply: true, isClaimed: () => false })

  const entry = result.entries.find((candidate) => candidate.path === worktree)
  assert.equal(entry?.removed, true)
  assert.deepEqual(result.removed, [worktree])
  assert.equal(existsSync(worktree), false)
})

test("the command line bootstraps a worktree and answers with json", async () => {
  const { repo, worktree } = makeFixture()
  const before = process.cwd()
  process.chdir(worktree)
  try {
    const code = await runCli(["worktree", "bootstrap", "--json"])
    assert.equal(code, 0)
  } finally {
    process.chdir(before)
  }
  assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "APP_SECRET=1\n")
  assert.equal(existsSync(join(repo, ".rattorney", "worktree.json")), true)
})

test("appendExcludePaths preserves existing lines when adding new entries", () => {
  const { repo } = makeFixture()
  const excludeFile = join(repo, ".git", "info", "exclude")
  writeFileSync(excludeFile, "# keep me\nexisting-entry\n", "utf8")
  const added = appendExcludePaths(excludeFile, ["existing-entry", "new-entry"])
  assert.deepEqual(added, ["new-entry"])
  const text = readFileSync(excludeFile, "utf8")
  assert.match(text, /# keep me/)
  assert.match(text, /existing-entry/)
  assert.match(text, /new-entry/)
})
}

// --- worktree-list.test.ts ---
{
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
  const repo = cloneScratchRepo(join(root, "repo"), {
    userEmail: "worktree@test",
    userName: "Worktree Test",
    readmeContent: "base\n",
    commitMessage: "init",
  })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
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
}

// --- worktree-missing-copy-dirs.test.ts ---
{
interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
}

function makeFixture(copyDirs: readonly string[], createInPrimary: readonly string[]): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-missing-copy-")))
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "wt@test"])
  git(["config", "user.name", "WT Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["config", "rattorney.commitGate", "false"])

  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\noptional/\n")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: copyDirs, link_dirs: [], isolated_branches: [] }),
    "utf8",
  )
  for (const rel of createInPrimary) {
    mkdirSync(join(repo, rel), { recursive: true })
    writeFileSync(join(repo, rel, "marker.txt"), "present\n")
  }
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["worktree", "add", "-q", "-b", "feature/missing-store", worktree])
  return { root, repo, worktree }
}

function excludeFileOf(cwd: string): string {
  return execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

async function runCliIn(
  cwd: string,
  argv: string[],
  store?: MemoryStore,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const before = process.cwd()
  const capture = captureStreams()
  process.chdir(cwd)
  try {
    const code = await runCli(argv, store)
    return { code, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") }
  } finally {
    process.chdir(before)
    capture.restore()
  }
}

test("bootstrapWorktree separates missing primary copy_dirs from already-present skipped entries", (t) => {
  const fixture = makeFixture(["node_modules", "dist"], ["dist"])
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const first = bootstrapWorktree({
    primaryRoot: fixture.repo,
    targetRoot: fixture.worktree,
    branch: "feature/missing-store",
    excludeFile: excludeFileOf(fixture.worktree),
  })
  assert.deepEqual(first.copiedDirs, ["dist"])
  assert.deepEqual(first.missingCopyDirs, ["node_modules"])
  assert.deepEqual(first.skipped, ["node_modules"])

  // Second run skips `dist` because target already holds it, and only lists `node_modules` as missing.
  const second = bootstrapWorktree({
    primaryRoot: fixture.repo,
    targetRoot: fixture.worktree,
    branch: "feature/missing-store",
    excludeFile: excludeFileOf(fixture.worktree),
  })
  assert.deepEqual(second.copiedDirs, [])
  assert.deepEqual(second.missingCopyDirs, ["node_modules"])
  assert.deepEqual(second.skipped, ["node_modules", "dist"])
})

test("rattorney worktree bootstrap refuses loudly with missing path and npm ci way out when primary lacks root node_modules", async (t) => {
  const fixture = makeFixture(["node_modules", "dist"], ["dist"])
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const textRun = await runCliIn(fixture.worktree, ["worktree", "bootstrap"])
  assert.equal(textRun.code, 1)
  assert.match(textRun.stderr, /REFUSED: worktree bootstrap cannot copy the configured root store "node_modules"\./)
  assert.ok(textRun.stderr.includes(join(fixture.repo, "node_modules")), "names missing primary node_modules path")
  assert.ok(textRun.stderr.includes(`cd ${fixture.repo} && npm ci`), "names npm ci way out in primary checkout")
  assert.ok(
    textRun.stderr.includes(`rattorney worktree bootstrap ${fixture.worktree}`),
    "names follow-up bootstrap command",
  )

  const jsonRun = await runCliIn(fixture.worktree, ["worktree", "bootstrap", "--json"])
  assert.equal(jsonRun.code, 1)
  const payload = JSON.parse(jsonRun.stdout) as {
    ok: boolean
    missingCopyDirs: string[]
    error: string
  }
  assert.equal(payload.ok, false)
  assert.deepEqual(payload.missingCopyDirs, ["node_modules"])
  assert.match(payload.error, /REFUSED:/)
  assert.match(payload.error, /npm ci/)
})

test("rattorney worktree bootstrap warns without failing when non-root copy_dirs are missing and root node_modules exists", async (t) => {
  const fixture = makeFixture(["node_modules", "optional/dist"], ["node_modules"])
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const run = await runCliIn(fixture.worktree, ["worktree", "bootstrap"])
  assert.equal(run.code, 0, run.stderr)
  assert.match(run.stderr, /WARNING:/)
  assert.match(run.stderr, /optional\/dist/)
  assert.equal(existsSync(join(fixture.worktree, "node_modules", "marker.txt")), true)
})

test("rattorney land preflight refuses missing root node_modules before before-hooks run and names npm ci way out", async (t) => {
  const fixture = makeFixture(["node_modules"], [])
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  const env = gitEnvironment()

  const hookMarker = join(fixture.root, "before-hook-ran")
  writeFileSync(
    join(fixture.worktree, ".rattorney", "land.json"),
    JSON.stringify({ before: [`node -e "require('node:fs').writeFileSync(${JSON.stringify(hookMarker)}, 'ran')"`] }),
    "utf8",
  )
  writeFileSync(join(fixture.worktree, "change.txt"), "hello\n")
  execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", "work"], { cwd: fixture.worktree, env })

  // Case A: primary also lacks root node_modules -> tells user to run npm ci in primary + bootstrap.
  const bothMissing = await runCliIn(fixture.worktree, ["land"], new MemoryStore())
  assert.equal(bothMissing.code, 1)
  assert.equal(existsSync(hookMarker), false, "before-hook must not run when root store is missing")
  assert.match(bothMissing.stderr, /REFUSED:/)
  assert.ok(bothMissing.stderr.includes(join(fixture.worktree, "node_modules")))
  assert.ok(bothMissing.stderr.includes(join(fixture.repo, "node_modules")))
  assert.ok(bothMissing.stderr.includes(`cd ${fixture.repo} && npm ci`))
  assert.ok(bothMissing.stderr.includes(`rattorney worktree bootstrap ${fixture.worktree}`))

  // Case B: primary has node_modules, worktree still unbootstrapped -> tells user to bootstrap.
  mkdirSync(join(fixture.repo, "node_modules"), { recursive: true })
  const worktreeOnlyMissing = await runCliIn(fixture.worktree, ["land"], new MemoryStore())
  assert.equal(worktreeOnlyMissing.code, 1)
  assert.equal(existsSync(hookMarker), false)
  assert.match(worktreeOnlyMissing.stderr, /REFUSED:/)
  assert.ok(worktreeOnlyMissing.stderr.includes(join(fixture.worktree, "node_modules")))
  assert.ok(worktreeOnlyMissing.stderr.includes(`rattorney worktree bootstrap ${fixture.worktree}`))
  assert.equal(worktreeOnlyMissing.stderr.includes("npm ci"), false)
})
}
