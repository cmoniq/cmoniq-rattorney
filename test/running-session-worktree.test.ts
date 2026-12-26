import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Event } from "@cmoniq/cmoniq-ide-adapter"
import { createDefaultSessionContractTool, createSessionContractTool, RequestContractEngine } from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { MemoryStore } from "../src/store/memory.js"
import { cleanWorktrees, DEFAULT_UNTOUCHED_AGE_MS } from "../src/worktree/clean-worktrees.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { defaultSessionActivityDir, noteSessionActivity, readSessionIdleMs } from "../src/worktree/session-activity.js"

/** Proves that the hourly cleanup spares the worktree of a session that is still running. */

interface Repo {
  readonly repo: string
  readonly git: (args: string[], cwd?: string) => string
}

function makeRepo(t: test.TestContext): Repo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-running-session-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string => execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "running@test"])
  git(["config", "user.name", "Running Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, ".rattorney", "worktree.json"), JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }))
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  return { repo, git }
}

/** A clean worktree of a session whose branch has landed: the cleanup may take it at any moment. */
function makeLandedWorktree({ repo, git }: Repo, sessionId: string): string {
  const created = createSessionWorktree({ repoRoot: repo, sessionId })
  git(["update-ref", `refs/landed/${created.branch}/2026-01-01`, "HEAD"])
  return created.path
}

/** A call that changes nothing: the records of the session do not notice it. */
function readCall(sessionId: string, cwd: string): Event {
  return { kind: "tool.before", ide: "claude-code", sessionId, cwd, tool: "Read", path: join(cwd, "README.md"), input: {} }
}

/** The cleanup as the timer of the machine runs it. */
async function runCleanup(repo: string, extra: readonly string[] = []): Promise<void> {
  const before = process.cwd()
  process.chdir(repo)
  try {
    assert.equal(await runCli(["worktree", "clean", "--apply", "--json", ...extra], new MemoryStore()), 0)
  } finally {
    process.chdir(before)
  }
}

test("the cleanup keeps the landed worktree of a running session and takes it after the end of the session", async (t) => {
  const repo = makeRepo(t)
  const worktree = makeLandedWorktree(repo, "ses_running")
  const tool = createDefaultSessionContractTool()

  await tool.handle(readCall("ses_running", worktree))
  await runCleanup(repo.repo)
  assert.equal(existsSync(worktree), true, "the session still works in its worktree")

  // OpenCode keeps the worktree at the end of the session, so the cleanup has to take it.
  await tool.handle({ kind: "session.end", ide: "opencode", sessionId: "ses_running", reason: "deleted" })
  await runCleanup(repo.repo)
  assert.equal(existsSync(worktree), false, "nobody works in the worktree any more")
})

test("the cleanup spares every kind of worktree of a session that did something within the age, and no longer", (t) => {
  const { repo, git } = makeRepo(t)
  const landed = makeLandedWorktree({ repo, git }, "ses_landed")
  const untouched = createSessionWorktree({ repoRoot: repo, sessionId: "ses_untouched" }).path
  const merged = createSessionWorktree({ repoRoot: repo, sessionId: "ses_merged" })
  writeFileSync(join(merged.path, "merged.txt"), "merged\n")
  git(["add", "merged.txt"], merged.path)
  git(["commit", "-q", "-m", "merged"], merged.path)
  git(["merge", "-q", "--ff-only", merged.branch])
  const clean = (idleMs: number | undefined) =>
    cleanWorktrees({
      repoRoot: repo,
      apply: false,
      isClaimed: () => false,
      nowMs: Date.now() + 2 * DEFAULT_UNTOUCHED_AGE_MS,
      sessionIdleMs: () => idleMs,
      findProcessInside: () => undefined,
    }).entries.map((entry) => [entry.path, entry.category, entry.reason])

  const removable = [[landed, "landed", ""], [merged.path, "merged-in-base", ""], [untouched, "untouched", ""]]
  assert.deepEqual(clean(undefined).sort(), removable, "nobody knows the session: the worktrees may go")
  assert.deepEqual(clean(DEFAULT_UNTOUCHED_AGE_MS).sort(), removable, "the session was silent for the whole age")
  const kept = [landed, merged.path, untouched].map((path) => [path, undefined, "its session was active 59 minute(s) ago"])
  assert.deepEqual(clean(DEFAULT_UNTOUCHED_AGE_MS - 1).sort(), kept, "the session is running")
})

test("a session that broke off gives its worktree free after the age, and its sign of life goes away", async (t) => {
  const repo = makeRepo(t)
  const broken = makeLandedWorktree(repo, "ses_broken")
  const running = makeLandedWorktree(repo, "ses_other")
  const signs = defaultSessionActivityDir()
  noteSessionActivity(signs, "ses_broken", Date.now() - DEFAULT_UNTOUCHED_AGE_MS)
  noteSessionActivity(signs, "ses_other")

  await runCleanup(repo.repo)
  assert.equal(existsSync(broken), false, "the session did nothing for an hour")
  assert.equal(readSessionIdleMs(signs, "ses_broken"), undefined, "its sign of life is gone")
  assert.equal(existsSync(running), true, "the other session is running")
  assert.notEqual(readSessionIdleMs(signs, "ses_other"), undefined, "its sign of life stays")
})

test("the end of a session frees its worktree at once, and the end of a turn does not", async (t) => {
  const repo = makeRepo(t)
  const store = new MemoryStore()
  const tool = createSessionContractTool({
    engine: new RequestContractEngine(store),
    store,
    defaultCwd: repo.repo,
    activityStateDir: defaultSessionActivityDir(),
    findProcessInside: () => undefined,
  })
  const ended = makeLandedWorktree(repo, "ses_ended")
  await tool.handle(readCall("ses_ended", ended))
  await tool.handle({ kind: "session.end", ide: "claude-code", sessionId: "ses_ended", reason: "logout" })
  assert.equal(existsSync(ended), false, "the end of the session takes the worktree itself")

  // Antigravity reports the end of every turn: the session is open and gets its next message.
  const { path: open } = createSessionWorktree({ repoRoot: repo.repo, sessionId: "ses_open" })
  await tool.handle({ ...readCall("ses_open", open), ide: "antigravity" })
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_open", reason: "NO_TOOL_CALL" })
  assert.notEqual(readSessionIdleMs(defaultSessionActivityDir(), "ses_open"), undefined, "the session is still running")
  await tool.handle({ kind: "session.end", ide: "antigravity", sessionId: "ses_open", reason: "USER_EXIT" })
  assert.equal(readSessionIdleMs(defaultSessionActivityDir(), "ses_open"), undefined, "the session has ended")
})

test("a state folder that nobody can write blocks no call of the agent", async (t) => {
  const { repo } = makeRepo(t)
  const store = new MemoryStore()
  const failures: string[] = []
  const file = join(repo, "a-file-and-no-folder")
  writeFileSync(file, "")
  const tool = createSessionContractTool({
    engine: new RequestContractEngine(store),
    store,
    defaultCwd: repo,
    activityStateDir: join(file, "session-activity"),
    onFailOpen: (where) => failures.push(where),
  })
  assert.deepEqual(await tool.handle(readCall("ses_blocked", repo)), [])
  assert.deepEqual(failures, ["session-activity"])
})
