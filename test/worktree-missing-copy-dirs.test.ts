import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { MemoryStore } from "../src/store/memory.js"
import { bootstrapWorktree } from "../src/worktree/bootstrap-worktree.js"
import { captureStreams } from "./cli-capture.js"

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
  const bothMissing = await runCliIn(fixture.worktree, ["land", "--local"], new MemoryStore())
  assert.equal(bothMissing.code, 1)
  assert.equal(existsSync(hookMarker), false, "before-hook must not run when root store is missing")
  assert.match(bothMissing.stderr, /REFUSED:/)
  assert.ok(bothMissing.stderr.includes(join(fixture.worktree, "node_modules")))
  assert.ok(bothMissing.stderr.includes(join(fixture.repo, "node_modules")))
  assert.ok(bothMissing.stderr.includes(`cd ${fixture.repo} && npm ci`))
  assert.ok(bothMissing.stderr.includes(`rattorney worktree bootstrap ${fixture.worktree}`))

  // Case B: primary has node_modules, worktree still unbootstrapped -> tells user to bootstrap.
  mkdirSync(join(fixture.repo, "node_modules"), { recursive: true })
  const worktreeOnlyMissing = await runCliIn(fixture.worktree, ["land", "--local"], new MemoryStore())
  assert.equal(worktreeOnlyMissing.code, 1)
  assert.equal(existsSync(hookMarker), false)
  assert.match(worktreeOnlyMissing.stderr, /REFUSED:/)
  assert.ok(worktreeOnlyMissing.stderr.includes(join(fixture.worktree, "node_modules")))
  assert.ok(worktreeOnlyMissing.stderr.includes(`rattorney worktree bootstrap ${fixture.worktree}`))
  assert.equal(worktreeOnlyMissing.stderr.includes("npm ci"), false)
})
