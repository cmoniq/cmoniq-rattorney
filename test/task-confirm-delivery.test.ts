import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

const WORKER = "worker"
const REPAIR = "the mirror sync ran again and wotter shows every target current"

/**
 * A task that landed on `branch` and stopped at the delivery step `activate`, the way a runner
 * leaves it when a post-landing step fails; the lease of the worker is released.
 */
async function landedWithFailedActivation(t: { after: (fn: () => void) => void }, branch = "main") {
  const dir = mkdtempSync(join(tmpdir(), "confirm-delivery-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "root")
  if (branch !== "main") git("switch", "-qc", branch)
  const store = new MemoryStore()
  const engine = new WorkEngine(store)
  const id = "task:confirm-delivery"
  const short = deriveShortTaskId(id)
  assert.ok((await engine.createTask({ id, title: "Land and activate", project: "demo", worktree: dir,
    verification: [{ check: "unit tests", status: "pending" }] })).ok)
  writeFileSync(join(dir, "file"), "change")
  git("add", "file")
  git("commit", "-qm", "change {" + short + "}")
  const landed = git("rev-parse", "HEAD")
  const lease = { taskId: id, sessionId: WORKER, worktree: dir, branch }
  assert.ok((await engine.claimTask(lease)).ok)
  const save = (next: "verify" | "activate", landedSha?: string) => engine.updateTask(id, {
    delivery: { next, branch, worktree: dir, headSha: landed, landedSha, ...(landedSha ? { retryRefresh: false } : {}) },
  }, { sessionId: WORKER, attempt: 1 })
  assert.ok((await save("verify")).ok)
  assert.equal((await engine.updateVerification({ ...lease, index: 1, status: "passed" })).value?.verification[0]?.revision, landed)
  assert.ok((await save("activate", landed)).ok)
  assert.ok((await engine.releaseTask({ taskId: id, sessionId: WORKER })).ok)
  const cmd = (...args: string[]) => runCliCapture(["task", ...args], store)
  const confirm = (session: string, reason?: string) => cmd("confirm-delivery", short, "--session", session,
    ...(reason === undefined ? [] : ["--reason", reason]))
  return { engine, id, short, landed, cmd, confirm }
}

test("TST-RAT-190: a landed task stopped at activation is confirmed by hand with a reason and then closes", async t => {
  const { engine, id, landed, cmd, confirm } = await landedWithFailedActivation(t)
  const refused = await engine.closeTask({ taskId: id })
  assert.equal(refused.ok, false)
  assert.equal(refused.detail, "Complete delivery and confirm the landed revision on main before closing.")
  assert.notEqual((await confirm("person")).code, 0)
  assert.notEqual((await confirm("person", "   ")).code, 0)
  const confirmed = await confirm("person", REPAIR)
  assert.equal(confirmed.code, 0, confirmed.err)
  const task = parseMarkedJson((await cmd("show", id)).out) as {
    delivery: { next: string; landedSha: string; retryRefresh?: boolean }; notes: Array<{ kind: string; text: string }>
  }
  assert.equal(task.delivery.next, "close")
  assert.equal(task.delivery.landedSha, landed)
  assert.equal(task.delivery.retryRefresh, undefined)
  const note = task.notes.at(-1)
  assert.equal(note?.kind, "info")
  assert.match(note?.text ?? "", new RegExp(`${landed}.*session person: ${REPAIR}$`))
  const closed = await engine.closeTask({ taskId: id })
  assert.ok(closed.ok, closed.detail)
  assert.notEqual((await confirm("person", REPAIR)).code, 0, "a closed task cannot be confirmed again")
})

test("TST-RAT-190: a confirmation is refused while another session holds the lease", async t => {
  const { engine, id, confirm } = await landedWithFailedActivation(t)
  assert.ok((await engine.claimTask({ taskId: id, sessionId: "other" })).ok)
  const refused = await confirm("person", REPAIR)
  assert.notEqual(refused.code, 0)
  assert.match(refused.err, /claimed by session other/)
})

test("TST-RAT-190: a confirmation is refused when the landed commit is not on main", async t => {
  const { confirm } = await landedWithFailedActivation(t, "side")
  const refused = await confirm("person", REPAIR)
  assert.notEqual(refused.code, 0)
  assert.match(refused.err, /Cannot confirm the landed commit [a-f0-9]{40} on main/)
})

test("TST-RAT-190: a task that has not landed cannot be confirmed", async t => {
  const store = new MemoryStore()
  const cmd = (...args: string[]) => runCliCapture(["task", ...args], store)
  const { id } = parseMarkedJson((await cmd("create", "--project", "demo", "--title", "Not landed")).out) as { id: string }
  const refused = await cmd("confirm-delivery", id, "--session", "person", "--reason", REPAIR)
  assert.notEqual(refused.code, 0)
  assert.match(refused.err, /waits for the delivery step "none"/)
  assert.equal((await cmd("confirm-delivery")).code, 2)
})
