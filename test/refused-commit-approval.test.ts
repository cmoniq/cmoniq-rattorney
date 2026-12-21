import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { git, initScratchRepo } from "./cli-helpers.js"
import {
  MemoryStore,
  RequestContractEngine,
  bindValidatedApproval,
  gitBuildApprovedTree,
  gitIsCommitApproved,
  runPostCommitHook,
  runPreCommitHook,
} from "../src/index.js"

/**
 * The approval of a commit that the commit-msg hook refused.
 *
 * pre-commit hands the approval to post-commit; when commit-msg refuses the message, git makes no
 * commit and post-commit never runs. The retry with a corrected message keeps the approval as long
 * as the staged tree is the same.
 */

const AGENT = { RATTORNEY_SESSION_ID: "ses_agent" }

/** A scratch repository with agent.txt staged and approved through a validated request. */
async function approvedRepo(): Promise<{ repo: string; store: MemoryStore; engine: RequestContractEngine }> {
  const repo = initScratchRepo()
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses_agent", prompt: "Add agent.txt", repo })
  const reading = await engine.recordReading({
    session: "ses_agent",
    requests: [{ "requested-action": "add agent.txt", "expected-result": "agent.txt exists" }],
  })
  const requestId = reading.raisedIds![0]!
  await engine.recordWrittenPaths("ses_agent", ["agent.txt"])
  writeFileSync(join(repo, "agent.txt"), "agent content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  const validatedTree = gitBuildApprovedTree(repo, ["agent.txt"])
  await engine.recordValidation({
    session: "ses_agent",
    requestId,
    verdict: "completed",
    expectedResult: "agent.txt exists",
    evidence: "the file holds the content",
  })
  const bound = await bindValidatedApproval(store, repo, { requestId, sessionId: "ses_agent", paths: ["agent.txt"], validatedTree })
  assert.equal(bound.approved, true, bound.reason)
  return { repo, store, engine }
}

test("the retry of a commit that commit-msg refused keeps the approval of the same staged tree", async (t) => {
  const { repo, store, engine } = await approvedRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  // pre-commit passes, then commit-msg refuses: no commit, no post-commit.
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 0)

  const retry = await runPreCommitHook(store, engine, repo, AGENT)
  assert.equal(retry.exitCode, 0, retry.stderr)
  git(repo, ["commit", "-m", "add agent.txt", "--", "agent.txt"])
  assert.equal((await runPostCommitHook(store, engine, repo)).exitCode, 0)
  assert.equal(await gitIsCommitApproved(store, repo, git(repo, ["rev-parse", "HEAD"]).trim()), true)

  // The commit that went through spends the approval: the next content needs its own.
  writeFileSync(join(repo, "agent.txt"), "changed content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 1)
})

test("the left-over approval of a refused commit does not cover a different staged tree", async (t) => {
  const { repo, store, engine } = await approvedRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 0)

  writeFileSync(join(repo, "agent.txt"), "other content\n", "utf8")
  git(repo, ["add", "agent.txt"])
  assert.equal((await runPreCommitHook(store, engine, repo, AGENT)).exitCode, 1)
})
