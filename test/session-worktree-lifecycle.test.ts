import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { runCli } from "../src/cli/main.js"
import { handleRattorneyMcpRequest } from "../src/adapters/mcp-server.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { gitDir } from "../src/hooks/git-checkout.js"
import { formatPreCommitOutageRefusal } from "../src/hooks/offline-recovery.js"
import { MemoryStore } from "../src/store/memory.js"
import { runRequestTool, sessionWorktreeNoteFor } from "../src/adapters/request-tool-core.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import {
  createSessionWorktree,
  declaresWorktreeDiscipline,
  sessionBranch,
  sessionWorktreePath,
} from "../src/worktree/create-session-worktree.js"
import { readWorktreeSession } from "../src/worktree/worktree-session.js"
import { captureStreams } from "./cli-capture.js"

/**
 * The worktree of a session, created by the lifecycle call of rattorney.
 *
 * Every test works in a scratch repository of its own: the hooks of this machine are turned off
 * in it (`core.hooksPath=/dev/null`), so nothing outside the scratch directory is touched.
 */

/** A scratch repository, with or without the marker of the discipline of the worktree. */
function makeRepo(declares: boolean): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-session-worktree-")))
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const env = gitEnvironment()
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "session@test"])
  git(["config", "user.name", "Session Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(repo, "README.md"), "the repository\n")
  if (declares) {
    mkdirSync(join(repo, ".rattorney"), { recursive: true })
    writeFileSync(
      join(repo, ".rattorney", "worktree.json"),
      JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }),
    )
  }
  git(["add", "."])
  git(["commit", "-q", "-m", "init"])
  return repo
}

/** The branch a checkout holds. */
function branchOf(path: string): string {
  return execFileSync("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).trim()
}

test("the worktree of a session is created on a branch of its own, inside .worktrees/", () => {
  const repo = makeRepo(true)
  const expectedPath = join(repo, ".worktrees", "abc123")
  try {
    const worktree = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })

    assert.equal(worktree.created, true, "the worktree is created")
    assert.equal(worktree.declared, true, "the repository declares the discipline")
    assert.equal(worktree.branch, sessionBranch("ses_abc123"), "the branch belongs to the session")
    assert.equal(worktree.branch, "session/abc123")
    assert.equal(
      worktree.path,
      expectedPath,
      "the worktree lives inside .worktrees/ under the checkout",
    )
    assert.ok(existsSync(worktree.path), "the worktree is there")
    assert.equal(branchOf(worktree.path), "session/abc123", "the worktree sits on the branch")
    assert.equal(
      readWorktreeSession(worktree.path),
      "ses_abc123",
      "the worktree carries the session that owns it",
    )
    const status = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }).trim()
    assert.equal(status, "", ".worktrees is excluded via .git/info/exclude so primary status stays clean")
  } finally {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", expectedPath], {
      encoding: "utf8",
    })
  }
})

test("a repository that does not declare the discipline gets no worktree", () => {
  const repo = makeRepo(false)
  try {
    assert.equal(declaresWorktreeDiscipline(repo), false, "the marker is missing")
    const worktree = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })

    assert.equal(worktree.created, false, "no worktree is created")
    assert.equal(worktree.declared, false, "the repository does not declare the discipline")
    assert.equal(existsSync(worktree.path), false, "nothing is written")
  } finally {
    // nothing to clean up: no worktree was created
  }
})

test("the call is idempotent: a worktree that exists already is the worktree of the session", () => {
  const repo = makeRepo(true)
  const path = sessionWorktreePath(repo, "ses_abc123")
  try {
    const first = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })
    const second = createSessionWorktree({ repoRoot: repo, sessionId: "ses_abc123" })

    assert.equal(first.created, true, "the first call creates the worktree")
    assert.equal(second.created, false, "the second call creates nothing")
    assert.equal(second.declared, true, "the discipline still holds")
    assert.equal(second.path, first.path, "the same worktree is named")
    assert.equal(second.branch, first.branch, "the same branch is named")
  } finally {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", path], { encoding: "utf8" })
  }
})

test("the lifecycle call of the command line names the worktree of the session", async () => {
  const repo = makeRepo(true)
  const expectedPath = join(repo, ".worktrees", "abc123")
  const before = process.cwd()
  const capture = captureStreams()
  try {
    process.chdir(repo)
    const code = await runCli(["worktree", "session", "ses_abc123", "--json"])
    capture.restore()

    assert.equal(code, 0, `the command succeeds, got: ${capture.stderr.join("")}`)
    const answer = JSON.parse(capture.stdout.join("")) as { path?: string; branch?: string }
    assert.equal(answer.path, expectedPath, "the path is named")
    assert.equal(answer.branch, "session/abc123", "the branch is named")
    assert.ok(existsSync(answer.path ?? ""), "the worktree is there")
  } finally {
    capture.restore()
    process.chdir(before)
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", expectedPath], {
      encoding: "utf8",
    })
  }
})

test("the command line refuses a repository that does not declare the discipline", async () => {
  const repo = makeRepo(false)
  const before = process.cwd()
  const capture = captureStreams()
  try {
    process.chdir(repo)
    const code = await runCli(["worktree", "session", "ses_abc123"])
    capture.restore()

    assert.equal(code, 1, "the command refuses")
    assert.match(
      capture.stderr.join(""),
      /does not declare the discipline of the worktree/,
      "the refusal names the verdict",
    )
  } finally {
    capture.restore()
    process.chdir(before)
  }
})

test("read_request does not create a session worktree unless the host opts in", async () => {
  const repo = makeRepo(true)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_no_opt_in"
  await engine.recordPrompt({ session, prompt: "Add a note." })
  const before = process.cwd()
  try {
    process.chdir(repo)
    const answer = await runRequestTool(
      "read_request",
      {
        facts: "Simon wants a note.",
        requests: [{ title: "Note", "requested-action": "add note", "expected-result": "note exists" }],
      },
      { engine, store, session },
    )
    assert.match(answer, /reading is on record/i)
    assert.doesNotMatch(answer, /The worktree of the session/)
    assert.equal(existsSync(sessionWorktreePath(repo, session)), false, "no worktree is created without opt-in")
  } finally {
    process.chdir(before)
  }
})

test("read_request creates the session worktree and appends its note when the host opts in", async () => {
  const repo = makeRepo(true)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_with_opt_in"
  await engine.recordPrompt({ session, prompt: "Add a note." })
  const worktreePath = sessionWorktreePath(repo, session)
  try {
    const answer = await runRequestTool(
      "read_request",
      {
        facts: "Simon wants a note.",
        requests: [{ title: "Note", "requested-action": "add note", "expected-result": "note exists" }],
      },
      { engine, store, session, ensureSessionWorktree: sessionWorktreeNoteFor(repo) },
    )
    assert.match(answer, /reading is on record/i)
    assert.ok(answer.includes(`The worktree of the session ${session} is ${worktreePath}.`))
    assert.ok(answer.includes(`Its branch is ${sessionBranch(session)}.`))
    assert.equal(existsSync(worktreePath), true, "the opted-in host creates the worktree")
  } finally {
    if (existsSync(worktreePath)) {
      execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], { encoding: "utf8" })
    }
  }
})

test("MCP validate_request binds commit approval to the session's linked worktree", async () => {
  const repo = makeRepo(true)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_mcp_wt_approval"
  const worktree = createSessionWorktree({ repoRoot: repo, sessionId: session })
  try {
    writeFileSync(join(worktree.path, "note.txt"), "edited inside linked worktree\n")
    await engine.recordPrompt({ session, prompt: "Add note.txt.", repo })
    await engine.recordReading({
      session,
      facts: "Add note.txt.",
      requests: [{ title: "Add note", "requested-action": "write note.txt", "expected-result": "note.txt exists" }],
    })
    const rec = await engine.currentRecord(session)
    assert.ok(rec)
    await engine.recordWrittenPaths(session, ["note.txt"])
    const reqId = rec.requests[0]!.id

    const res = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "validate_request",
          arguments: {
            session,
            request: reqId,
            verdict: "completed",
            expected_result: "note.txt exists",
            evidence: "wrote note.txt in linked worktree",
          },
        },
      },
      { engine, store, work: new WorkEngine(store), defaultSession: session, repoRoot: repo },
    )
    const text = (res?.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ?? ""
    assert.match(text, /Validation recorded/i)
    const wtToken = await store.getApprovalToken(gitDir(worktree.path))
    assert.ok(wtToken, "approval token is bound to the linked worktree gitDir")
    assert.equal(wtToken.requestId, reqId)
    const primaryToken = await store.getApprovalToken(gitDir(repo))
    assert.equal(primaryToken, undefined, "primary checkout receives no stray approval token")
  } finally {
    if (existsSync(worktree.path)) {
      execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktree.path], { encoding: "utf8" })
    }
  }
})

test("formatPreCommitOutageRefusal uses offline-mode headline when offline cache holds no approval", async () => {
  const repo = makeRepo(false)
  const store = new MemoryStore()
  const text = await formatPreCommitOutageRefusal(
    store,
    repo,
    new Error("The board http://127.0.0.1:8787 is unreachable and the offline cache holds no approval for /repo."),
    {},
    ["README.md"],
  )
  assert.match(text, /Offline mode: no commit approval is bound for this checkout:/)
})

test("createSessionWorktree reattaches when the session branch exists without its worktree directory", () => {
  const repo = makeRepo(true)
  const session = "ses_reattach"
  const worktreePath = sessionWorktreePath(repo, session)
  try {
    const first = createSessionWorktree({ repoRoot: repo, sessionId: session })
    assert.equal(first.created, true)
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], { encoding: "utf8" })
    assert.equal(existsSync(worktreePath), false)

    const second = createSessionWorktree({ repoRoot: repo, sessionId: session })
    assert.equal(second.created, true)
    assert.equal(second.declared, true)
    assert.equal(second.branch, sessionBranch(session))
    assert.equal(existsSync(worktreePath), true)
    assert.equal(branchOf(worktreePath), sessionBranch(session))
  } finally {
    if (existsSync(worktreePath)) {
      execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], { encoding: "utf8" })
    }
  }
})

test("read_request still returns its recorded reading when ensureSessionWorktree throws", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_wt_throws"
  const logs: string[] = []
  await engine.recordPrompt({ session, prompt: "Add a note." })

  const answer = await runRequestTool(
    "read_request",
    {
      facts: "Simon wants a note.",
      requests: [{ title: "Note", "requested-action": "add note", "expected-result": "note exists" }],
    },
    {
      engine,
      store,
      session,
      log: (line) => logs.push(line),
      ensureSessionWorktree: () => {
        throw new Error("simulated git worktree failure")
      },
    },
  )
  assert.match(answer, /reading is on record/i)
  assert.equal(logs.some((line) => line.includes("simulated git worktree failure")), true)
})
