import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

async function setup(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "revision-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "root")
  const store = new MemoryStore()
  const engine = new WorkEngine(store)
  const id = "task:revision"
  const short = deriveShortTaskId(id)
  const cmd = (...args: string[]) => runCliCapture(["task", ...args], store)
  const commit = (text: string) => {
    writeFileSync(join(dir, "file"), text)
    git("add", "file")
    git("commit", "-qm", "change {" + short + "}: " + text)
    return git("rev-parse", "HEAD")
  }
  assert.ok((await engine.createTask({ id, title: "Verify revision", project: "demo", worktree: dir,
    verification: [{ check: "unit tests", status: "pending" }] })).ok)
  return { dir, git, engine, id, short, cmd, commit }
}

test("TST-RAT-186: replacement is explicit, exact and rechecked without touching WIP", async t => {
  const { dir, git, engine, id, short, cmd, commit } = await setup(t)
  const unrelated = git("rev-parse", "HEAD")
  git("switch", "-qc", "old")
  const old = commit("old")
  git("switch", "-q", "main")
  const replacement = commit("replacement")
  git("switch", "-q", "old")
  writeFileSync(join(dir, "wip"), "pending")
  const review = (by = replacement, reason = "reviewed fixes") => cmd("supersede-attempt", short,
    "--session", "review", "--commit", old, "--by", by, "--reason", reason)
  const verify = (sha: string) => cmd("verify", id, "--index", "1", "--status", "passed", "--revision", sha)
  assert.notEqual((await review()).code, 0)
  assert.notEqual((await verify(old)).code, 0)
  assert.equal((await verify(unrelated)).code, 0)
  assert.notEqual((await review(unrelated)).code, 0)
  assert.notEqual((await review()).code, 0)
  assert.equal((await verify(replacement)).code, 0)
  assert.notEqual((await review(replacement, " ")).code, 0)
  assert.equal((await engine.closeTask({ taskId: id })).reason, "unlanded")
  const recorded = await review()
  assert.equal(recorded.code, 0, recorded.err)
  assert.equal((await review()).code, 0)
  const task = parseMarkedJson((await cmd("show", id)).out)
  assert.equal(task.supersededAttempts.length, 1)
  assert.equal(task.supersededAttempts[0].commit, old)
  assert.equal(task.status, "open")
  assert.equal(git("rev-parse", "HEAD"), old)
  assert.equal(readFileSync(join(dir, "wip"), "utf8"), "pending")
  await verify(unrelated)
  assert.equal((await engine.closeTask({ taskId: id, force: true })).reason, "unlanded")
  await verify(replacement)
  git("switch", "-qc", "later")
  writeFileSync(join(dir, "later"), "additional work")
  git("add", "later")
  git("commit", "-qm", "change {" + short + "}: later work")
  assert.equal((await engine.closeTask({ taskId: id })).reason, "unlanded")
  git("switch", "-q", "main")
  git("cherry-pick", "later")
  // The earlier reference remains preserved. Check closure against the recorded revision.
  assert.ok((await engine.closeTask({ taskId: id })).ok)
})

test("TST-RAT-186: changed code cannot inherit a pass from another delivery revision", async t => {
  const { dir, engine, id, commit } = await setup(t)
  const headSha = commit("first")
  const lease = { taskId: id, sessionId: "worker", worktree: dir, branch: "main" }
  assert.ok((await engine.claimTask(lease)).ok)
  const save = (next: "verify" | "close", landedSha?: string) => engine.updateTask(id, {
    delivery: { next, branch: "main", worktree: dir, headSha, landedSha },
  }, { sessionId: "worker", attempt: 1 })
  assert.ok((await save("verify")).ok)
  const check = () => engine.updateVerification({ ...lease, index: 1, status: "passed" })
  writeFileSync(join(dir, "file"), "dirty")
  assert.equal((await check()).ok, false)
  writeFileSync(join(dir, "file"), "first")
  assert.equal((await check()).value?.verification[0]?.revision, headSha)
  assert.equal((await engine.closeTask(lease)).reason, "unlanded")
  const landed = commit("second")
  assert.ok((await save("close", landed)).ok)
  assert.equal((await engine.closeTask({ ...lease, force: true })).reason, "unlanded")
  assert.equal((await check()).value?.verification[0]?.revision, landed)
  assert.ok((await engine.closeTask(lease)).ok)
})

/** Verify a task on its branch, move main, rebase the branch onto it and land it; `rework` changes the patch. */
async function landAfterMainMoved(t: { after: (fn: () => void) => void }, rework: boolean) {
  const { dir, git, engine, id, commit } = await setup(t)
  git("switch", "-qc", "work")
  const headSha = commit("task change")
  const lease = { taskId: id, sessionId: "worker", worktree: dir, branch: "work" }
  assert.ok((await engine.claimTask(lease)).ok)
  const save = (next: "verify" | "close", landedSha?: string) => engine.updateTask(id, {
    delivery: { next, branch: "work", worktree: dir, headSha, landedSha },
  }, { sessionId: "worker", attempt: 1 })
  assert.ok((await save("verify")).ok)
  assert.equal((await engine.updateVerification({ ...lease, index: 1, status: "passed" })).value?.verification[0]?.revision, headSha)
  git("switch", "-q", "main")
  writeFileSync(join(dir, "other"), "work of another session")
  git("add", "other")
  git("commit", "-qm", "another session lands first")
  git("switch", "-q", "work")
  git("rebase", "-q", "main")
  if (rework) {
    writeFileSync(join(dir, "file"), "task change, reworked during the landing")
    git("commit", "-q", "--amend", "-a", "--no-edit")
  }
  const landed = git("rev-parse", "HEAD")
  git("switch", "-q", "main")
  git("merge", "-q", "--ff-only", "work")
  assert.notEqual(landed, headSha)
  assert.ok((await save("close", landed)).ok)
  return engine.closeTask(lease)
}

test("TST-RAT-186: a pass at the verified head holds when the landing only rebased the same patch onto a newer main", async t => {
  const closed = await landAfterMainMoved(t, false)
  assert.ok(closed.ok, closed.reason)
})

test("TST-RAT-186: a pass at the verified head does not hold when the landing changed the patch", async t => {
  const closed = await landAfterMainMoved(t, true)
  assert.equal(closed.ok, false)
  assert.equal(closed.reason, "unlanded")
  assert.match(closed.detail ?? "", /^Verify "unit tests" again at [a-f0-9]{40} before closing\.$/)
})
