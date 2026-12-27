import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createCodexAdapter, runHook, sessionBranch } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { createContractPublisher } from "../src/index.js"
import { serviceEnv, startFakeService } from "./service-fixtures.js"

/**
 * TST-RAT-002, TST-RAT-072, TST-RAT-139: Git worktree diff write tracking in dedicated
 * session worktrees, with static write-detect fallback for shared checkouts.
 */
function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" })
}

function makeGitFixture(t: test.TestContext, sessionId: string, withWorktree: boolean) {
  const root = mkdtempSync(join(tmpdir(), "rattorney-git-diff-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  const worktree = join(root, "worktree")
  const state = join(root, "state")
  const hooks = join(root, "hooks")
  mkdirSync(repo)
  mkdirSync(state)
  mkdirSync(hooks)
  git(repo, ["init", "-q", "-b", "main"])
  git(repo, ["config", "core.hooksPath", hooks])
  git(repo, ["config", "user.email", "test@localhost"])
  git(repo, ["config", "user.name", "Test"])
  if (withWorktree) {
    mkdirSync(join(repo, ".rattorney"))
    writeFileSync(join(repo, ".rattorney", "worktree.json"), "{}\n")
  }
  mkdirSync(join(repo, "docs"))
  writeFileSync(join(repo, "docs", "guide.md"), "before\n")
  writeFileSync(join(repo, "notes.txt"), "hello\n")
  git(repo, ["add", "-A"])
  git(repo, ["commit", "-q", "-m", "initial"])
  if (withWorktree) {
    git(repo, ["worktree", "add", "-q", "-b", sessionBranch(sessionId), worktree])
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_STATE_HOME: state,
    CMONIQ_TOOLS_FILE: join(root, "cmoniq-tools.json"),
  }
  return { root, repo, worktree: withWorktree ? worktree : repo, state, env }
}

test("TST-RAT-002, TST-RAT-139: dedicated session worktree tracks script and git apply writes via Git diff without bogus static tokens", async (t) => {
  const sessionId = "ses_git_diff_wt"
  const fixture = makeGitFixture(t, sessionId, true)
  const service = await startFakeService(t, fixture.state)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const contractTool = createSessionContractTool({
    engine,
    store,
    defaultCwd: fixture.worktree,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    publishContract: (ide, session, input) =>
      createContractPublisher({ engine, store, env: serviceEnv(fixture.state), program: ide }).publish(session, input),
  })
  const adapter = createCodexAdapter()

  await engine.recordPrompt({ session: sessionId, prompt: "Generate docs and apply patch", repo: fixture.worktree })
  await engine.recordReading({
    session: sessionId,
    requests: [{ "requested-action": "update files", "expected-result": "files updated" }],
  })

  const runShellCall = async (command: string, perform: () => void) => {
    const base = {
      session_id: sessionId,
      turn_id: "turn-1",
      transcript_path: "/tmp/codex/rollout.jsonl",
      cwd: fixture.worktree,
      model: "gpt-6-luna",
      permission_mode: "default",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: `exec-${Math.random().toString(36).slice(2)}`,
    }
    service.publications.splice(0)
    await runHook({ adapter, tools: [contractTool], payload: { ...base, hook_event_name: "PreToolUse" }, env: fixture.env })
    perform()
    await runHook({
      adapter,
      tools: [contractTool],
      payload: { ...base, hook_event_name: "PostToolUse", tool_response: { output: "ok" } },
      env: fixture.env,
    })
    return service.publications.map(({ value }) => value.lastWrite as { paths: string[] } | undefined)
  }

  // 1. Opaque script writes two files: Git diff catches both for recordWrittenPaths and lastWrite.
  const scriptPubs = await runShellCall("python3 gen.py", () => {
    writeFileSync(join(fixture.worktree, "docs", "generated.md"), "auto\n")
    writeFileSync(join(fixture.worktree, "docs", "guide.md"), "after script\n")
  })
  assert.deepEqual(
    scriptPubs.map((p) => p?.paths),
    [[join(fixture.worktree, "docs/generated.md"), join(fixture.worktree, "docs/guide.md")]],
    "script writes are published in lastWrite",
  )
  assert.deepEqual((await engine.governingRecord(sessionId))?.paths, ["docs/generated.md", "docs/guide.md"])

  // 2. git apply modifies notes.txt: Git diff catches it even though static parser yields nothing.
  const patchFile = join(fixture.root, "change.patch")
  writeFileSync(
    patchFile,
    [
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1 @@",
      "-hello",
      "+patched",
      "",
    ].join("\n"),
  )
  const applyPubs = await runShellCall(`git apply ${patchFile}`, () => {
    git(fixture.worktree, ["apply", patchFile])
  })
  assert.deepEqual(applyPubs.map((p) => p?.paths), [[join(fixture.worktree, "notes.txt")]])
  assert.ok((await engine.governingRecord(sessionId))?.paths?.includes("notes.txt"))

  // 3. touch -d '2 days ago' notes.txt: static parser would emit bogus "2 days ago"; Git diff records zero ghosts.
  const touchPubs = await runShellCall("touch -d '2 days ago' notes.txt", () => {
    // No content change on notes.txt -> zero Git diff.
  })
  assert.deepEqual(touchPubs, [], "zero-diff command in worktree emits no lastWrite and no bogus parsed tokens")
  assert.ok(
    !(await engine.governingRecord(sessionId))?.paths?.some((p) => p.includes("2 days ago")),
    "bogus shell token is never recorded in governing record paths",
  )
})

test("TST-RAT-002: shared checkout without session worktree keeps static write-detect fallback", async (t) => {
  const sessionId = "ses_shared_fallback"
  const fixture = makeGitFixture(t, sessionId, false)
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store, new WorkEngine(store))
  const contractTool = createSessionContractTool({
    engine,
    store,
    defaultCwd: fixture.repo,
    guardMode: () => "off",
    checkoutGuardMode: () => "off",
    publishContract: async () => {},
  })
  const adapter = createCodexAdapter()

  await engine.recordPrompt({ session: sessionId, prompt: "Write file in shared checkout", repo: fixture.repo })
  await engine.recordReading({
    session: sessionId,
    requests: [{ "requested-action": "write notes", "expected-result": "notes written" }],
  })

  const base = {
    session_id: sessionId,
    turn_id: "turn-1",
    transcript_path: "/tmp/codex/rollout.jsonl",
    cwd: fixture.repo,
    model: "gpt-6-luna",
    permission_mode: "default",
    tool_name: "Bash",
    tool_input: { command: "echo hi >> notes.txt" },
    tool_use_id: "exec-shared",
  }
  await runHook({ adapter, tools: [contractTool], payload: { ...base, hook_event_name: "PreToolUse" }, env: fixture.env })
  writeFileSync(join(fixture.repo, "notes.txt"), "hello\nhi\n")
  await runHook({
    adapter,
    tools: [contractTool],
    payload: { ...base, hook_event_name: "PostToolUse", tool_response: { output: "ok" } },
    env: fixture.env,
  })

  assert.deepEqual((await engine.governingRecord(sessionId))?.paths, ["notes.txt"])
})
