import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { appendExcludePaths } from "../src/worktree/exclude-paths.js"
import { runCli } from "../src/cli/main.js"
import { bootstrapWorktree } from "../src/worktree/bootstrap-worktree.js"
import { cleanWorktrees } from "../src/worktree/clean-worktrees.js"
import { createWorktree } from "../src/worktree/create-worktree.js"
import { listWorktrees } from "../src/worktree/list-worktrees.js"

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

/** Build a scratch repository with a linked worktree. */
function makeFixture(isolated = false): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-worktree-")))
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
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
