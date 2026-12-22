import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { git, initScratchRepo } from "./cli-helpers.js"
import { agentSessionOf } from "../src/core/agent-session.js"
import { isOwnerCommit } from "../src/hooks/git-context.js"
import { MemoryStore, RequestContractEngine, runPreCommitHook } from "../src/index.js"

/**
 * Who commits: the owner at the keyboard or an agent.
 *
 * The environments are the ones the agentic IDEs give to the commands they run by themselves,
 * without a plugin of Cmoniq. A plugin that is missing must not turn an agent into the owner.
 */
const AGENT_ENVIRONMENTS = [
  { name: "Claude Code with its session", env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "ses_claude" }, session: "ses_claude" },
  { name: "Claude Code without a session", env: { CLAUDECODE: "1" }, session: "" },
  { name: "Codex", env: { CODEX_THREAD_ID: "thread_codex" }, session: "thread_codex" },
  { name: "OpenCode", env: { OPENCODE_SESSION_ID: "ses_open" }, session: "ses_open" },
  { name: "the hand-off of ide-adapter", env: { RATTORNEY_SESSION_ID: "ses_named" }, session: "ses_named" },
] as const

for (const { name, env, session } of AGENT_ENVIRONMENTS) {
  test(`an unapproved commit of ${name} is refused`, async (t) => {
    const repo = initScratchRepo()
    t.after(() => rmSync(repo, { recursive: true, force: true }))
    const store = new MemoryStore()
    writeFileSync(join(repo, "agent.txt"), "content\n", "utf8")
    git(repo, ["add", "agent.txt"])

    assert.equal(agentSessionOf(env), session)
    assert.equal(isOwnerCommit(repo, env), false)
    const outcome = await runPreCommitHook(store, new RequestContractEngine(store), repo, env)
    assert.equal(outcome.exitCode, 1, outcome.stderr)
  })
}

test("a commit without a mark of an agent stays the commit of the owner", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()
  writeFileSync(join(repo, "owner.txt"), "content\n", "utf8")
  git(repo, ["add", "owner.txt"])
  assert.equal(isOwnerCommit(repo, {}), true)
  assert.equal((await runPreCommitHook(store, new RequestContractEngine(store), repo, {})).exitCode, 0)
})

test("the session a tool named wins over the one of the IDE", () => {
  assert.equal(agentSessionOf({ RATTORNEY_SESSION_ID: "named", CLAUDE_CODE_SESSION_ID: "ide" }), "named")
})
