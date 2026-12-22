import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { cleanWorktrees } from "../src/worktree/clean-worktrees.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { refreshCleanSessionWorktree } from "../src/worktree/refresh-session-worktree.js"
import { findUnlandedSiblingOverlaps, findUpstreamFileDrift } from "../src/worktree/worktree-overlaps.js"

interface Fixture {
  readonly root: string
  readonly repo: string
  readonly remote: string
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnvironment(), encoding: "utf8" })
}

function commitFile(cwd: string, file: string, content: string, message: string): string {
  mkdirSync(join(cwd, file, ".."), { recursive: true })
  writeFileSync(join(cwd, file), content)
  runGit(cwd, ["add", file])
  runGit(cwd, ["commit", "-q", "-m", message])
  return runGit(cwd, ["rev-parse", "HEAD"]).trim()
}

function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-fresh-")))
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env: gitEnvironment() })
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  runGit(repo, ["init", "-q", "-b", "main"])
  runGit(repo, ["config", "user.email", "test@localhost"])
  runGit(repo, ["config", "user.name", "Test User"])
  runGit(repo, ["config", "core.hooksPath", "/dev/null"])
  runGit(repo, ["remote", "add", "origin", remote])
  writeFileSync(join(repo, ".rattorney", "worktree.json"), JSON.stringify({ copy_dirs: [], link_dirs: [] }))
  writeFileSync(join(repo, "src.ts"), "export const v = 1\n")
  runGit(repo, ["add", "-A"])
  runGit(repo, ["commit", "-q", "-m", "init"])
  runGit(repo, ["push", "-q", "-u", "origin", "main"])
  return { root, repo, remote }
}

test("clean 0-ahead session worktree fast-forwards to origin/main and stays reclaimable as untouched", (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const wt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_alpha" })
  assert.equal(wt.created, true)
  const initialSha = runGit(wt.path, ["rev-parse", "HEAD"]).trim()

  const newerSha = commitFile(fixture.repo, "upstream.txt", "new\n", "advance main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const refreshed = refreshCleanSessionWorktree(wt.path)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.previousSha, initialSha)
  assert.equal(refreshed.currentSha, newerSha)
  assert.equal(runGit(wt.path, ["rev-parse", "HEAD"]).trim(), newerSha)

  // Calling createSessionWorktree on an existing stale worktree also refreshes it cleanly.
  const newerSha2 = commitFile(fixture.repo, "upstream2.txt", "new2\n", "advance main again")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])
  const reopened = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_alpha" })
  assert.equal(reopened.created, false)
  assert.equal(runGit(wt.path, ["rev-parse", "HEAD"]).trim(), newerSha2)

  // Fast-forward refresh entries must keep an untouched session worktree reclaimable.
  const cleaned = cleanWorktrees({
    repoRoot: fixture.repo,
    apply: false,
    isClaimed: () => false,
    untouchedMinAgeMs: 0,
    findProcessInside: () => undefined,
  })
  const entry = cleaned.entries.find((e) => e.branch === "session/alpha")
  assert.equal(entry?.category, "untouched", entry?.reason)
})

test("landed session worktree that later fast-forwards on origin/main remains reclaimable as landed", (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const wt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_landed" })
  const landedSha = commitFile(wt.path, "done.txt", "landed\n", "landed work")
  runGit(wt.path, ["push", "-q", "origin", "HEAD:main"])
  runGit(fixture.repo, ["merge", "--ff-only", "origin/main"])
  runGit(fixture.repo, ["update-ref", "refs/landed/session/landed/2026-01-01T00-00-00-000Z", landedSha])

  const laterSha = commitFile(fixture.repo, "other.txt", "later\n", "another landing")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  const refreshed = refreshCleanSessionWorktree(wt.path)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.currentSha, laterSha)

  const cleaned = cleanWorktrees({
    repoRoot: fixture.repo,
    apply: true,
    isClaimed: () => false,
    untouchedMinAgeMs: 3_600_000,
    findProcessInside: () => undefined,
  })
  const entry = cleaned.entries.find((e) => e.branch === "session/landed")
  assert.equal(entry?.category, "landed", entry?.reason)
  assert.equal(entry?.removed, true)
})

test("refresh skips dirty, ahead, non-session, and primary checkouts without losing work", (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const dirtyWt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_dirty" })
  const aheadWt = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_ahead" })
  const featPath = join(fixture.root, "feat-wt")
  runGit(fixture.repo, ["worktree", "add", "-q", "-b", "feature/keep", featPath])

  writeFileSync(join(dirtyWt.path, "wip.txt"), "uncommitted\n")
  const aheadSha = commitFile(aheadWt.path, "mine.txt", "unlanded\n", "unlanded commit")

  commitFile(fixture.repo, "upstream.txt", "new\n", "advance main")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  assert.equal(refreshCleanSessionWorktree(dirtyWt.path).refreshed, false)
  assert.equal(refreshCleanSessionWorktree(aheadWt.path).refreshed, false)
  assert.equal(runGit(aheadWt.path, ["rev-parse", "HEAD"]).trim(), aheadSha)
  assert.equal(refreshCleanSessionWorktree(featPath).refreshed, false)
  assert.equal(refreshCleanSessionWorktree(fixture.repo).refreshed, false)
})

test("detects unlanded sibling worktree overlaps and upstream file drift without blocking writes", async (t) => {
  const fixture = makeFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const wtA = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_a" })
  const wtB = createSessionWorktree({ repoRoot: fixture.repo, sessionId: "ses_b" })

  // Session A commits src.ts without landing (request already closed/absent).
  commitFile(wtA.path, "src.ts", "export const v = 2\n", "session A edits src.ts")

  // Meanwhile origin/main advances and modifies shared-main.ts and doc.md.
  commitFile(fixture.repo, "shared-main.ts", "export const m = 1\n", "main edits shared-main.ts")
  commitFile(fixture.repo, "doc.md", "updated doc\n", "main edits doc.md")
  runGit(fixture.repo, ["push", "-q", "origin", "main"])

  // Session B also committed shared-main.ts on the old base.
  commitFile(wtB.path, "shared-main.ts", "export const m = 2\n", "session B edits shared-main.ts")

  const siblingOverlaps = findUnlandedSiblingOverlaps({
    repoRoot: wtB.path,
    currentBranch: wtB.branch,
    paths: ["src.ts", "unrelated.ts"],
  })
  assert.equal(siblingOverlaps.length, 1)
  assert.equal(siblingOverlaps[0]?.path, "src.ts")
  assert.equal(siblingOverlaps[0]?.branch, "session/a")
  assert.equal(siblingOverlaps[0]?.commitsAhead, 1)

  const branchDrift = findUpstreamFileDrift({ repoRoot: wtB.path })
  assert.ok(branchDrift)
  assert.equal(branchDrift.behind, 2)
  assert.deepEqual(branchDrift.overlappingPaths, ["shared-main.ts"])

  // Verify end-to-end through session-contract-tool: prompt emits drift warning, tool.before emits sibling & drift advisories.
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const tool = createSessionContractTool({
    engine,
    store,
    defaultCwd: wtB.path,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
  })

  const promptActions = await tool.handle({
    kind: "prompt",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    prompt: "continue working",
    origin: "user",
    marks: [],
    ideDetails: {},
    sources: {},
  })
  assert.ok(
    promptActions.some((a) => a.kind === "say" && a.text.includes("shared-main.ts") && a.text.includes("origin/main")),
    `expected drift advisory on prompt, got: ${JSON.stringify(promptActions)}`,
  )

  await engine.recordReading({
    session: "ses_b",
    requests: [{ "requested-action": "edit files", "expected-result": "files updated" }],
  })

  const writeActions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    tool: "write_file",
    path: join(wtB.path, "src.ts"),
  })
  assert.equal(writeActions.some((a) => a.kind === "refuse"), false)
  assert.ok(
    writeActions.some((a) => a.kind === "say" && a.text.includes("src.ts") && a.text.includes("session/a")),
    `expected sibling overlap advisory, got: ${JSON.stringify(writeActions)}`,
  )

  const driftWriteActions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    tool: "write_file",
    path: join(wtB.path, "doc.md"),
  })
  assert.ok(
    driftWriteActions.some((a) => a.kind === "say" && a.text.includes("doc.md") && a.text.includes("origin/main")),
    `expected upstream file-drift advisory on write, got: ${JSON.stringify(driftWriteActions)}`,
  )

  // Second write to the same file does not repeat the same advisory.
  const repeatActions = await tool.handle({
    kind: "tool.before",
    ide: "antigravity",
    sessionId: "ses_b",
    cwd: wtB.path,
    tool: "write_file",
    path: join(wtB.path, "src.ts"),
  })
  assert.deepEqual(repeatActions, [])
})
