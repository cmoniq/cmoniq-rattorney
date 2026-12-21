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
