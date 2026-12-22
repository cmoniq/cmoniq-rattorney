import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"

test("TST-RAT-043: completion waits for the task patch on main even from another branch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "task-landing-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "root")
  git("switch", "-qc", "session/work")
  const engine = new WorkEngine(new MemoryStore())
  const id = "task:landing"
  const task = { id, title: "Land changes", project: "rattorney", worktree: dir }
  assert.ok((await engine.createTask(task)).ok)
  writeFileSync(join(dir, "file"), "change")
  git("add", "file")
  git("commit", "-qm", "change {" + deriveShortTaskId(id) + "}: work")
  const sha = git("rev-parse", "HEAD")
  git("switch", "-q", "main")
  git("commit", "--allow-empty", "-qm", "advance")
  assert.equal((await engine.closeTask({ taskId: id })).reason, "unlanded")
  assert.equal((await engine.closeTask({ taskId: id, force: true })).reason, "unlanded")
  assert.equal((await engine.getTask(id))?.status, "open")
  await engine.createTask({ ...task, id: "task:linked", commits: [sha] })
  assert.equal((await engine.closeTask({ taskId: "task:linked" })).reason, "unlanded")
  await engine.createTask({ ...task, id: "task:other" })
  assert.ok((await engine.closeTask({ taskId: "task:other" })).ok)
  git("cherry-pick", sha)
  assert.notEqual(git("rev-parse", "HEAD"), sha)
  assert.ok((await engine.closeTask({ taskId: id })).ok)
  assert.ok((await engine.closeTask({ taskId: "task:linked" })).ok)
})

test("TST-RAT-043: commits on origin/main satisfy closeTask even when local main diverged", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "task-landing-origin-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "root")
  const rootSha = git("rev-parse", "HEAD")
  git("update-ref", "refs/remotes/origin/main", rootSha)

  // Session work branch creates a task-tagged commit.
  git("switch", "-qc", "session/work")
  const engine = new WorkEngine(new MemoryStore())
  const id = "task:origin-landed"
  const shortId = deriveShortTaskId(id)
  const task = { id, title: "Land on origin/main", project: "rattorney", worktree: dir }
  assert.ok((await engine.createTask(task)).ok)
  writeFileSync(join(dir, "feature.txt"), "feature change\n")
  git("add", "feature.txt")
  git("commit", "-qm", `work {${shortId}}: add feature`)
  const workSha = git("rev-parse", "HEAD")

  // Parallel session advances local main with unrelated unpushed work.
  git("switch", "-q", "main")
  writeFileSync(join(dir, "other.txt"), "parallel session work\n")
  git("add", "other.txt")
  git("commit", "-qm", "parallel unpushed work")

  // Still refused before the patch reaches either main or origin/main.
  assert.equal((await engine.closeTask({ taskId: id })).reason, "unlanded")

  // Simulate online landing onto origin/main (rebased onto rootSha -> new SHA on origin/main)
  // while local main stays diverged on the parallel session's commits.
  git("switch", "-q", "--detach", rootSha)
  git("commit", "--allow-empty", "-qm", "upstream advance")
  git("cherry-pick", workSha)
  const originTip = git("rev-parse", "HEAD")
  assert.notEqual(originTip, workSha)
  git("update-ref", "refs/remotes/origin/main", originTip)
  git("switch", "-q", "main")

  // Rebased patch on origin/main satisfies both tagged branch commit and linked commit.
  assert.ok((await engine.createTask({ ...task, id: "task:origin-linked", commits: [workSha] })).ok)
  assert.ok((await engine.closeTask({ taskId: id })).ok)
  assert.ok((await engine.closeTask({ taskId: "task:origin-linked" })).ok)

  // A genuinely unlanded commit on another branch is still refused even when origin/main exists.
  const unlandedId = "task:still-unlanded"
  assert.ok((await engine.createTask({ ...task, id: unlandedId })).ok)
  git("switch", "-qc", "session/unlanded", rootSha)
  writeFileSync(join(dir, "pending.txt"), "not landed\n")
  git("add", "pending.txt")
  git("commit", "-qm", `wip {${deriveShortTaskId(unlandedId)}}: pending`)
  assert.equal((await engine.closeTask({ taskId: unlandedId })).reason, "unlanded")
})

test("TST-RAT-043: local main landing still satisfies closeTask when origin/main lags behind", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "task-landing-local-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "root")
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"))

  git("switch", "-qc", "session/offline")
  const engine = new WorkEngine(new MemoryStore())
  const id = "task:local-landed"
  assert.ok((await engine.createTask({ id, title: "Local land", project: "rattorney", worktree: dir })).ok)
  writeFileSync(join(dir, "offline.txt"), "offline change\n")
  git("add", "offline.txt")
  git("commit", "-qm", `offline {${deriveShortTaskId(id)}}: work`)
  const sha = git("rev-parse", "HEAD")

  // Fast-forward local main only (simulating rattorney land --local).
  git("switch", "-q", "main")
  git("merge", "--ff-only", "-q", sha)
  assert.ok((await engine.closeTask({ taskId: id })).ok)
})
