// Proves rattorney land preconditions, conflict backup ref, and ledger rebase continuity.
import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { landBranch } from "../src/land/land-branch.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { createWorktreeTemplate, initStandardWorktreeFixture } from "./git-worktree-template.js"
import {
  assertNamesCommand,
  commitInWorktree,
  fixtureEnv,
  landCli,
  makeFixture as makeWayOutFixture,
  removeFixture,
} from "./land-way-out-helpers.js"

/**
 * Proves TST-RAT-153 and SRQ-RAT-168: core branch landing behavior, worktree cleanup,
 * rebased commit ledger attribution, and actionable way-out commands on refusals & reports.
 */

interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

const LAND_TEMPLATE = createWorktreeTemplate("rattorney-land-", (fixture) =>
  initStandardWorktreeFixture(fixture),
)

function makeFixture(t: test.TestContext): Fixture {
  return LAND_TEMPLATE.clone(t, true)
}

function land(
  fixture: Fixture,
  overrides: Partial<Parameters<typeof landBranch>[0]> = {},
): ReturnType<typeof landBranch> {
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
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    stamp: "2026-01-01",
    ...overrides,
  })
}

test("pre-flight refusals (primary checkout, base branch, unknown base, unapproved commit, missing header, dirty worktree) name way-out commands", async (t) => {
  const fixture = makeFixture(t)

  const primary = await land(fixture, { repoRoot: fixture.repo, worktreePath: fixture.repo, isPrimaryCheckout: true, branch: "main" })
  assert.equal(primary.ok, false)
  assert.match(primary.problems.join("\n"), /primary checkout/)
  assertNamesCommand(primary.problems.join("\n"))
  assert.match(primary.problems.join("\n"), /rattorney land/)

  const onBase = await land(fixture, { branch: "main", base: "main" })
  assert.equal(onBase.ok, false)
  assertNamesCommand(onBase.problems.join("\n"))

  const unknownBase = await land(fixture, { base: "nope" })
  assert.equal(unknownBase.ok, false)
  assertNamesCommand(unknownBase.problems.join("\n"))
  assert.match(unknownBase.problems.join("\n"), /git fetch/)

  const unapproved = await land(fixture, { commitGateEnabled: true, checkLedger: async () => ["no approval in the ledger"] })
  assert.equal(unapproved.ok, false)
  assertNamesCommand(unapproved.problems.join("\n"))
  assert.match(unapproved.problems.join("\n"), /rattorney commit attest --sha /)

  const badHeader = await land(fixture, { commitGateEnabled: true, commitFormatEnabled: true, checkCommitFormat: async () => ["the header is missing"] })
  assert.equal(badHeader.ok, false)
  assertNamesCommand(badHeader.problems.join("\n"))
  assert.match(badHeader.problems.join("\n"), /git commit --amend/)

  writeFileSync(join(fixture.worktree, "dirty.txt"), "uncommitted\n")
  const dirty = await land(fixture)
  assert.equal(dirty.ok, false)
  assert.match(dirty.problems.join("\n"), /carries a change/)
  assertNamesCommand(dirty.problems.join("\n"))
  assert.match(dirty.problems.join("\n"), /git stash/)
})

test("landing refuses a branch with merge commits and names git rebase", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "other.txt"), "other\n")
  execFileSync("git", ["add", "-A"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "other"], { cwd: fixture.repo, env })
  execFileSync("git", ["merge", "-q", "--no-ff", "-m", "merge main", "main"], { cwd: fixture.worktree, env })

  const result = await land(fixture)
  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /merge commit/)
  assertNamesCommand(result.problems.join("\n"))
  assert.match(result.problems.join("\n"), /git rebase/)
})

test("dry run (API and CLI) reports work and changes nothing", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()

  const result = await land(fixture, { dryRun: true })
  assert.equal(result.dryRun, true)
  assert.equal(result.published, false)
  assert.equal(result.commits.length, 1)

  const before = process.cwd()
  process.chdir(fixture.worktree)
  try {
    // The commit is not recorded in this fresh MemoryStore ledger, so dry-run reports the refusal (exit 1).
    assert.equal(await runCli(["land", "--dry-run", "--json"], new MemoryStore()), 1)
  } finally {
    process.chdir(before)
  }
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/landed"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
  assert.equal(refs, "")
  assert.equal(existsSync(join(fixture.repo, ".git/worktrees/wt")), true)
})

test("land surfaces ledger store errors instead of misreporting them as unapproved commits", async (t) => {
  const fixture = makeWayOutFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  execFileSync("git", ["config", "rattorney.commitGate", "true"], { cwd: fixture.repo, env })
  execFileSync("git", ["config", "rattorney.commitFormat", "false"], { cwd: fixture.repo, env })
  commitInWorktree(fixture, "feature.txt")

  const failingStore = new MemoryStore()
  failingStore.isCommitApproved = async () => {
    throw new Error("sqlite disk I/O failure")
  }
  const res = await landCli(fixture, ["land", "--dry-run", "--json"], failingStore)
  assert.equal(res.code, 1)
  const payload = JSON.parse(res.stdout) as { ok: boolean; problems: string[] }
  assert.equal(payload.ok, false)
  const joined = payload.problems.join("\n")
  assert.match(joined, /could not be read.*sqlite disk I\/O failure/i)
  assert.doesNotMatch(joined, /holds no approval for it/)
})

test("dry run on a dirty branch reports problems, names the resolving command, and exits with refusal code (text and --json)", async (t) => {
  const fixture = makeWayOutFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: fixture.repo, env })
  execFileSync("git", ["config", "rattorney.commitFormat", "false"], { cwd: fixture.repo, env })
  commitInWorktree(fixture, "feature.txt")
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.worktree, env, encoding: "utf8" }).trim()

  // Clean dry run succeeds with exit code 0 and changes nothing (text and --json).
  const cleanText = await landCli(fixture, ["land", "--dry-run"], new MemoryStore())
  assert.equal(cleanText.code, 0, cleanText.stderr)
  assert.match(cleanText.stdout, /DRY RUN: nothing is changed/)
  assert.match(cleanText.stdout, new RegExp(commitSha))

  const cleanJson = await landCli(fixture, ["land", "--dry-run", "--json"], new MemoryStore())
  assert.equal(cleanJson.code, 0, cleanJson.stderr)
  const cleanPayload = JSON.parse(cleanJson.stdout) as { ok: boolean; dryRun: boolean; problems: string[]; commits: string[] }
  assert.equal(cleanPayload.ok, true)
  assert.equal(cleanPayload.dryRun, true)
  assert.deepEqual(cleanPayload.problems, [])
  assert.deepEqual(cleanPayload.commits, [commitSha])

  // Uncommitted file: real landing and dry run both refuse with the same exit code and problem wording.
  writeFileSync(join(fixture.worktree, "uncommitted.txt"), "dirty\n")

  const realRefusal = await landCli(fixture, ["land"], new MemoryStore())
  assert.equal(realRefusal.code, 1)

  const dirtyText = await landCli(fixture, ["land", "--dry-run"], new MemoryStore())
  assert.equal(dirtyText.code, realRefusal.code)
  assert.match(dirtyText.stderr, /carries a change/)
  assert.match(dirtyText.stderr, /uncommitted\.txt/)
  assertNamesCommand(dirtyText.stderr)
  assert.match(dirtyText.stderr, /git stash/)
  assert.doesNotMatch(dirtyText.stdout, /The commits that would land: none/)

  const dirtyJson = await landCli(fixture, ["land", "--dry-run", "--json"], new MemoryStore())
  assert.equal(dirtyJson.code, realRefusal.code)
  const dirtyPayload = JSON.parse(dirtyJson.stdout) as {
    branch: string
    base: string
    remote: string
    mode: string
    ok: boolean
    dryRun: boolean
    problems: string[]
    openTasks: unknown[]
  }
  assert.equal(dirtyPayload.branch, "feature/x")
  assert.equal(dirtyPayload.base, "main")
  assert.equal(dirtyPayload.remote, "origin")
  assert.equal(dirtyPayload.ok, false)
  assert.equal(dirtyPayload.dryRun, true)
  assert.ok(Array.isArray(dirtyPayload.openTasks))
  assert.match(dirtyPayload.problems.join("\n"), /carries a change/)
  assert.match(dirtyPayload.problems.join("\n"), /git stash/)
})

test("WF-RAT-07: landing pushes to remote, removes worktree and backup ref, and --keep-worktree preserves checkout", async (t) => {
  const env = gitEnvironment()

  // Default landing pushes & removes worktree
  {
    const fixture = makeFixture(t)
    const tip = execFileSync("git", ["rev-parse", "feature/x"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
    const result = await land(fixture)
    assert.equal(result.ok, true)
    assert.equal(result.published, true)
    assert.equal(result.landedRef, "refs/landed/feature/x/2026-01-01")
    assert.equal(existsSync(join(fixture.worktree, "feature.txt")), false)
    const remaining = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads/feature/x", result.backupRef], { cwd: fixture.repo, env, encoding: "utf8" })
    assert.equal(remaining, "")
    const remoteHead = execFileSync("git", ["rev-parse", "main"], { cwd: fixture.remote, env, encoding: "utf8" }).trim()
    assert.equal(remoteHead, tip)
  }

  // --keep-worktree preserves ordinary branch & checkout while releasing backup ref
  {
    const fixture = makeFixture(t)
    const result = await land(fixture, { keepWorktree: true })
    assert.ok(result.ok)
    assert.ok(existsSync(join(fixture.worktree, "feature.txt")))
    const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads/feature/x", result.backupRef], { cwd: fixture.repo, env, encoding: "utf8" })
    assert.equal(refs.trim(), "refs/heads/feature/x")
  }
})

test("WF-RAT-07: conflict and push refusal preserve backup ref, abort cleanly, and name rattorney land way-out", async (t) => {
  const env = gitEnvironment()

  // Conflict
  {
    const fixture = makeFixture(t)
    writeFileSync(join(fixture.repo, "README.md"), "changed on main\n")
    execFileSync("git", ["add", "-A"], { cwd: fixture.repo, env })
    execFileSync("git", ["commit", "-q", "-m", "change on main"], { cwd: fixture.repo, env })
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
    writeFileSync(join(fixture.worktree, "README.md"), "changed on the branch\n")
    execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
    execFileSync("git", ["commit", "-q", "-m", "change on the branch"], { cwd: fixture.worktree, env })

    const result = await land(fixture)
    assert.equal(result.ok, false)
    assert.match(result.problems.join("\n"), /conflict/)
    assertNamesCommand(result.problems.join("\n"))
    assert.match(result.problems.join("\n"), /rattorney land/)
    const backup = execFileSync("git", ["rev-parse", "refs/land-backup/feature/x"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
    assert.equal(backup.length, 40)
    assert.equal(existsSync(join(fixture.worktree, ".git/rebase-merge")), false)
  }

  // Push refused (read-only remote)
  {
    const fixture = makeFixture(t)
    execFileSync("chmod", ["-R", "a-w", fixture.remote])
    const result = await land(fixture)
    assert.equal(result.ok, false)
    assertNamesCommand(result.problems.join("\n"))
    assert.match(result.problems.join("\n"), /rattorney land/)
  }
})

test("local landing fast-forwards main, supports custom landed-ref prefix and skipFfBase for dirty primary checkouts", async (t) => {
  const env = gitEnvironment()

  // Dirty primary with skipFfBase defers primary fast-forward and keeps backupRef.
  {
    const fixture = makeFixture(t)
    const beforeMain = execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
    writeFileSync(join(fixture.repo, "README.md"), "dirty primary\n")
    const skipped = await land(fixture, { remote: "", skipFfBase: true, keepWorktree: true, landedRefPrefix: "refs/landed-offline" })
    assert.equal(skipped.ok, true)
    assert.equal(skipped.published, false)
    assert.equal(skipped.backupSha.length, 40)
    assert.equal(execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim(), beforeMain)
  }

  // Clean primary fast-forwards local main with default and custom landedRefPrefix.
  {
    const fixture = makeFixture(t)
    const before = execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
    const offline = await land(fixture, { remote: "", keepWorktree: true, landedRefPrefix: "refs/landed-offline" })
    assert.equal(offline.ok, true)
    assert.equal(offline.landedRef, "refs/landed-offline/feature/x/2026-01-01")
    const after = execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim()
    assert.notEqual(after, before)
  }
})

test("landing records rebased commits under original request and session attribution before push", async (t) => {
  const fixture = makeFixture(t)
  const env = gitEnvironment()
  const originalSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.worktree, env, encoding: "utf8" }).trim()

  writeFileSync(join(fixture.repo, "other.txt"), "upstream work\n")
  execFileSync("git", ["add", "other.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "upstream work"], { cwd: fixture.repo, env })
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })

  const approved = new Set<string>([originalSha])
  const recorded: Array<{ sha: string; requestId?: string; sessionId?: string }> = []
  const result = await land(fixture, {
    commitGateEnabled: true,
    keepWorktree: true,
    checkLedger: (sha) => (approved.has(sha) ? [] : ["missing from ledger"]),
    findLedgerEntry: (sha) => (sha === originalSha ? { requestId: "req-orig", sessionId: "ses-orig" } : undefined),
    recordLedger: (sha, attribution) => {
      recorded.push({ sha, ...attribution })
      approved.add(sha)
    },
    requestId: "req-fallback",
    sessionId: "ses-fallback",
  })

  assert.equal(result.ok, true)
  assert.equal(result.unknown, false)
  assert.equal(recorded.length, 1)
  assert.notEqual(recorded[0]?.sha, originalSha)
  assert.equal(recorded[0]?.sha, result.landedSha)
  assert.equal(recorded[0]?.requestId, "req-orig")
  assert.equal(recorded[0]?.sessionId, "ses-orig")
})

test("session worktrees (sibling and .worktrees/<slug>) stay open by default and are removed on --finish", async (t) => {
  const env = gitEnvironment()

  // Sibling checkout (OpenCode layout)
  {
    const { repo, worktree } = makeFixture(t)
    const sessionDir = repo + ".live"
    execFileSync("git", ["branch", "-m", "session/live"], { cwd: worktree, env })
    execFileSync("git", ["worktree", "move", worktree, sessionDir], { cwd: repo, env })
    const before = process.cwd()
    process.chdir(sessionDir)
    try {
      const store = new MemoryStore()
      await gitRecordApprovedCommit(store, sessionDir)
      assert.equal(await runCli(["land", "--json"], store), 0)
      assert.ok(existsSync(join(sessionDir, "feature.txt")))
      assert.ok(existsSync(join(repo, "feature.txt")))

      writeFileSync(join(sessionDir, "done.txt"), "done\n")
      execFileSync("git", ["add", "done.txt"], { cwd: sessionDir, env })
      execFileSync("git", ["commit", "-q", "-m", "done"], { cwd: sessionDir, env })
      await gitRecordApprovedCommit(store, sessionDir)
      assert.equal(await runCli(["land", "--finish", "--json"], store), 0)
      assert.equal(existsSync(join(sessionDir, "done.txt")), false)
      assert.ok(existsSync(join(repo, "done.txt")))
    } finally {
      process.chdir(before)
    }
  }

  // In-repo .worktrees/<slug> layout
  {
    const { repo, worktree } = makeFixture(t)
    const sessionDir = join(repo, ".worktrees", "inrepo")
    mkdirSync(join(repo, ".worktrees"), { recursive: true })
    execFileSync("git", ["branch", "-m", "session/inrepo"], { cwd: worktree, env })
    execFileSync("git", ["worktree", "move", worktree, sessionDir], { cwd: repo, env })
    const before = process.cwd()
    process.chdir(sessionDir)
    try {
      const store = new MemoryStore()
      await gitRecordApprovedCommit(store, sessionDir)
      assert.equal(await runCli(["land", "--json"], store), 0)
      assert.ok(existsSync(join(sessionDir, "feature.txt")), ".worktrees/<slug> stays open without --finish")
      assert.ok(existsSync(join(repo, "feature.txt")))

      writeFileSync(join(sessionDir, "second.txt"), "two\n")
      execFileSync("git", ["add", "second.txt"], { cwd: sessionDir, env })
      execFileSync("git", ["commit", "-q", "-m", "second"], { cwd: sessionDir, env })
      await gitRecordApprovedCommit(store, sessionDir)
      assert.equal(await runCli(["land", "--finish", "--json"], store), 0)
      assert.equal(existsSync(join(sessionDir, "second.txt")), false)
      assert.ok(existsSync(join(repo, "second.txt")))
    } finally {
      process.chdir(before)
    }
  }
})

test("running the unapproved-commit attest way-out records the commit in the ledger and lets land succeed", async (t) => {
  const fixture = makeWayOutFixture()
  t.after(() => removeFixture(fixture))
  const env = fixtureEnv()
  execFileSync("git", ["config", "rattorney.commitGate", "true"], { cwd: fixture.repo, env })
  execFileSync("git", ["config", "rattorney.commitFormat", "false"], { cwd: fixture.repo, env })
  commitInWorktree(fixture, "rebased.txt")
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.worktree, env, encoding: "utf8" }).trim()

  const store = new MemoryStore()
  const refused = await landCli(fixture, ["land"], store)
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, new RegExp(`rattorney commit attest --sha ${sha} --request <request-id>`))

  const previousSession = process.env.RATTORNEY_SESSION_ID
  process.env.RATTORNEY_SESSION_ID = "ses-recovery"
  t.after(() => {
    if (previousSession === undefined) delete process.env.RATTORNEY_SESSION_ID
    else process.env.RATTORNEY_SESSION_ID = previousSession
  })

  const attested = await landCli(fixture, ["commit", "attest", "--sha", sha, "--request", "req-recovery"], store)
  assert.equal(attested.code, 0, attested.stderr)

  const entry = await landCli(fixture, ["commit", "ledger-entry", "--sha", sha], store)
  assert.equal(entry.code, 0, entry.stderr)
  assert.match(entry.stdout, /request req-recovery/)
  assert.match(entry.stdout, /session ses-recovery/)

  const landed = await landCli(fixture, ["land"], store)
  assert.equal(landed.code, 0, landed.stderr)
  assert.equal(execFileSync("git", ["rev-parse", "main"], { cwd: fixture.repo, env, encoding: "utf8" }).trim(), sha)
})

test("landing reports and unreachable-remote refusal name resolving commands (realign, git stash, retry/worktree create without --local)", async (t) => {
  const env = fixtureEnv()

  // Local base diverged -> names rattorney primary realign
  {
    const fixture = makeWayOutFixture()
    t.after(() => removeFixture(fixture))
    execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: fixture.repo, env })
    writeFileSync(join(fixture.repo, "local.txt"), "local\n")
    execFileSync("git", ["add", "."], { cwd: fixture.repo, env })
    execFileSync("git", ["commit", "-q", "-m", "local work"], { cwd: fixture.repo, env })
    const run = await landCli(fixture, ["land", "--remote", "origin"])
    assert.equal(run.code, 0)
    assertNamesCommand(run.stdout)
    assert.match(run.stdout, /rattorney primary realign/)
  }

  // Dirty primary -> names git stash
  {
    const fixture = makeWayOutFixture()
    t.after(() => removeFixture(fixture))
    execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: fixture.repo, env })
    writeFileSync(join(fixture.repo, "uncommitted.txt"), "work\n")
    const run = await landCli(fixture, ["land", "--remote", "origin"])
    assert.equal(run.code, 0)
    assertNamesCommand(run.stdout)
    assert.match(run.stdout, /git stash/)
  }

  // Unreachable configured remote -> names retry & worktree create without --local
  {
    const fixture = makeWayOutFixture()
    t.after(() => removeFixture(fixture))
    execFileSync("git", ["config", "rattorney.commitGate", "false"], { cwd: fixture.repo, env })
    execFileSync("git", ["remote", "set-url", "origin", join(fixture.root, "gone.git")], { cwd: fixture.repo, env })
    const store = new CachedRemoteStore({
      remote: new RemoteHttpStore({ url: "http://127.0.0.1:1", token: "t", timeoutMs: 300 }),
      cacheDir: join(fixture.root, "cache"),
      sessionId: "ses_land_way_out_unreachable",
    })
    const run = await landCli(fixture, ["land"], store)
    assert.equal(run.code, 1)
    assertNamesCommand(run.stderr)
    assert.match(run.stderr, /rattorney land --base main --remote origin/)
    assert.match(run.stderr, /rattorney worktree create <next-branch> --from feature\/x/)
    assert.doesNotMatch(run.stderr, /--local/)
  }
})
