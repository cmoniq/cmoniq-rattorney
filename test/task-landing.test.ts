import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, WorkEngine } from "../src/index.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

// --- task-landing.test.ts ---
{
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

test("TST-RAT-043: dangling pre-rewrite SHAs in task.commits do not block closing once landed on main", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "task-landing-dangling-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "root")

  const engine = new WorkEngine(new MemoryStore())
  const id = "task:amended-delivery"
  const shortId = deriveShortTaskId(id)

  // Session creates a commit (recorded by post-commit), then amends it before landing.
  git("switch", "-qc", "session/amend")
  writeFileSync(join(dir, "file.txt"), "v1\n")
  git("add", "file.txt")
  git("commit", "-qm", `work {${shortId}}: draft`)
  const preRewriteSha = git("rev-parse", "HEAD")

  writeFileSync(join(dir, "file.txt"), "v2 final\n")
  git("add", "file.txt")
  git("commit", "-q", "--amend", "-m", `work {${shortId}}: final`)
  const finalSha = git("rev-parse", "HEAD")
  assert.notEqual(preRewriteSha, finalSha)

  // Land finalSha onto main and delete the session branch; preRewriteSha remains dangling in .git/objects.
  git("switch", "-q", "main")
  git("merge", "--ff-only", "-q", finalSha)
  git("branch", "-d", "session/amend")
  assert.equal(git("rev-parse", "--verify", preRewriteSha + "^{commit}"), preRewriteSha)

  // 1. Delivery-tracked task with both pre-rewrite and final SHAs in task.commits closes cleanly.
  assert.ok((await engine.createTask({
    id,
    title: "Amended delivery task",
    project: "rattorney",
    worktree: dir,
    commits: [preRewriteSha, finalSha],
    verification: [{ check: "tests pass", status: "pending" }],
  })).ok)
  assert.ok((await engine.claimTask({ taskId: id, sessionId: "worker", worktree: dir, branch: "session/amend" })).ok)
  assert.ok((await engine.updateTask(id, {
    delivery: { next: "close", branch: "session/amend", worktree: dir, headSha: finalSha, landedSha: finalSha },
  }, { sessionId: "worker", attempt: 1 })).ok)
  assert.ok((await engine.updateVerification({ taskId: id, sessionId: "worker", index: 1, status: "passed" })).ok)
  assert.ok((await engine.closeTask({ taskId: id, sessionId: "worker" })).ok)

  // 2. Non-delivery task whose amended commit landed on main also closes cleanly.
  const humanId = "task:amended-human"
  assert.ok((await engine.createTask({
    id: humanId,
    title: "Amended human task",
    project: "rattorney",
    worktree: dir,
    commits: [preRewriteSha, finalSha],
  })).ok)
  assert.ok((await engine.closeTask({ taskId: humanId })).ok)

  // 3. A dangling SHA when NOTHING for the task ever landed on main is STILL refused.
  git("switch", "-qc", "session/abandoned")
  writeFileSync(join(dir, "abandoned.txt"), "never landed\n")
  git("add", "abandoned.txt")
  git("commit", "-qm", "work {t-abnd01}: never landed")
  const abandonedSha = git("rev-parse", "HEAD")
  git("switch", "-q", "main")
  git("branch", "-D", "session/abandoned")
  const abandonedId = "task:abandoned-only"
  assert.ok((await engine.createTask({
    id: abandonedId,
    title: "Abandoned work",
    project: "rattorney",
    worktree: dir,
    commits: [abandonedSha],
  })).ok)
  assert.equal((await engine.closeTask({ taskId: abandonedId })).reason, "unlanded")

  // 4. An unlanded SHA still reachable on a live branch is STILL refused even after finalSha landed.
  git("switch", "-qc", "session/extra-wip")
  writeFileSync(join(dir, "extra.txt"), "unlanded extra\n")
  git("add", "extra.txt")
  git("commit", "-qm", "extra wip without tag")
  const liveExtraSha = git("rev-parse", "HEAD")
  git("switch", "-q", "main")
  const liveExtraId = "task:live-extra"
  assert.ok((await engine.createTask({
    id: liveExtraId,
    title: "Has extra live branch commit",
    project: "rattorney",
    worktree: dir,
    commits: [finalSha, liveExtraSha],
  })).ok)
  assert.equal((await engine.closeTask({ taskId: liveExtraId })).reason, "unlanded")
})
}

// --- task-delivery.test.ts ---
{
test("TST-RAT-185: only the live attempt can checkpoint delivery across claims", async () => {
  const store = new MemoryStore()
  const run = (...args: string[]) => runCliCapture(["task", ...args], store)
  const created = await run("create", "--project", "demo", "--title", "Resume delivery")
  const { id } = parseMarkedJson(created.out) as { id: string }
  const claim = (s: string) => run("claim", id, "--session", s, "--branch", "topic", "--worktree", "/repo")
  const record = { next: "land", branch: "topic", worktree: "/repo", headSha: "a".repeat(40) }
  const save = (s: string, attempt: number, patch = {}) => run("delivery", id, "--session", s,
    "--attempt", String(attempt), "--record", JSON.stringify({ ...record, ...patch }))
  assert.equal((await claim("one")).code, 0)
  for (const patch of [{ next: "other" }, { headSha: "bad" }, { next: "close" }, { branch: "wrong" }])
    assert.notEqual((await save("one", 1, patch)).code, 0)
  const saved = await save("one", 1)
  assert.equal(saved.code, 0, saved.err)
  assert.equal((await run("release", id, "--session", "one")).code, 0)
  assert.notEqual((await save("one", 1)).code, 0)
  assert.equal((await claim("two")).code, 0)
  assert.deepEqual((parseMarkedJson((await run("show", id)).out) as { delivery: unknown }).delivery, record)
  assert.notEqual((await save("one", 1)).code, 0)
  assert.notEqual((await save("two", 1)).code, 0)
  assert.equal((await save("two", 2, { next: "close", landedSha: "b".repeat(40) })).code, 0)
})

test("TST-RAT-185: delivery checkpoint validates optional non-empty host, retains it across release/reclaim, and exposes compact delivery in task ready", async () => {
  const store = new MemoryStore()
  const run = (...args: string[]) => runCliCapture(["task", ...args], store)
  const created = await run("create", "--project", "demo", "--title", "Host-bound delivery")
  const { id } = parseMarkedJson(created.out) as { id: string }
  const claim = (s: string) => run("claim", id, "--session", s, "--branch", "topic", "--worktree", "/repo")
  const base = { next: "verify", branch: "topic", worktree: "/repo", headSha: "c".repeat(40) }
  const save = (s: string, attempt: number, patch: Record<string, unknown> = {}) =>
    run("delivery", id, "--session", s, "--attempt", String(attempt), "--record", JSON.stringify({ ...base, ...patch }))

  assert.equal((await claim("worker-a")).code, 0)

  for (const badHost of ["", "   ", 42, null, {}]) {
    const refused = await save("worker-a", 1, { host: badHost })
    assert.notEqual(refused.code, 0, `expected refusal for host=${JSON.stringify(badHost)}`)
    assert.match(refused.err, /Delivery host must be a non-empty string/)
  }

  const withHost = { ...base, host: "dev-workstation" }
  const saved = await save("worker-a", 1, { host: "dev-workstation" })
  assert.equal(saved.code, 0, saved.err)
  assert.deepEqual(JSON.parse(saved.out), withHost)

  // Release: task is ready again and ready summary exposes the saved delivery checkpoint with host.
  assert.equal((await run("release", id, "--session", "worker-a")).code, 0)
  const ready = JSON.parse((await run("ready", "--project", "demo")).out) as Array<{
    id: string
    delivery?: unknown
  }>
  const readyEntry = ready.find((entry) => entry.id === id)
  assert.deepEqual(readyEntry?.delivery, withHost)

  // Reclaim preserves the stored host-bearing delivery checkpoint.
  assert.equal((await claim("worker-b")).code, 0)
  const shown = parseMarkedJson((await run("show", id)).out) as { delivery: unknown }
  assert.deepEqual(shown.delivery, withHost)
})
}

// --- task-confirm-delivery.test.ts ---
{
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

test("TST-RAT-190, WF-RAT-06: a landed task stopped at activation is confirmed by hand with a reason and then closes", async t => {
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
}

// --- task-renew.test.ts ---
{
test("rattorney task renew extends a live lease without bumping attempt or overwriting claimedAt", async () => {
  const store = new MemoryStore()
  const run = (...args: string[]) => runCliCapture(["task", ...args], store)

  const created = await run("create", "--project", "demo", "--title", "Long running worker")
  assert.equal(created.code, 0, created.err)
  const { id, shortId } = parseMarkedJson(created.out) as { id: string; shortId: string }

  const claimed = await run("claim", id, "--session", "worker-1", "--branch", "topic", "--worktree", "/repo", "--lease-min", "10")
  assert.equal(claimed.code, 0, claimed.err)
  const before = parseMarkedJson((await run("show", id)).out) as {
    claim: { sessionId: string; claimedAt: string; leaseExpiresAt: string; attempt: number; branch: string; worktree: string }
  }
  assert.equal(before.claim.attempt, 1)

  const renewed = await run("renew", shortId, "--session", "worker-1", "--lease-min", "90")
  assert.equal(renewed.code, 0, renewed.err)
  const after = parseMarkedJson((await run("show", id)).out) as {
    claim: { sessionId: string; claimedAt: string; leaseExpiresAt: string; attempt: number; branch: string; worktree: string }
  }
  assert.equal(after.claim.sessionId, "worker-1")
  assert.equal(after.claim.attempt, 1)
  assert.equal(after.claim.claimedAt, before.claim.claimedAt)
  assert.equal(after.claim.branch, "topic")
  assert.equal(after.claim.worktree, "/repo")
  assert.ok(
    Date.parse(after.claim.leaseExpiresAt) > Date.parse(before.claim.leaseExpiresAt) + 60 * 60_000,
    `expected lease expiry to extend beyond 70m ahead of initial 10m lease: ${before.claim.leaseExpiresAt} -> ${after.claim.leaseExpiresAt}`,
  )
})

test("rattorney task renew keeps the length of the lease it replaces and never shortens it", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const at = new Date("2026-12-23T09:00:00.000Z")
  await engine.createTask({ id: "task:lease", title: "Long lease", project: "demo", now: at })

  const claimed = await engine.claimTask({
    taskId: "task:lease",
    sessionId: "worker-1",
    leaseMs: 90 * 60_000,
    now: at,
  })
  assert.equal(claimed.ok, true, claimed.detail)
  assert.equal(claimed.value?.claim?.leaseExpiresAt, new Date(at.getTime() + 90 * 60_000).toISOString())

  // A renewal without a length of its own keeps the length of the lease it replaces and
  // moves the expiry forward.
  const renewed = await engine.renewLease({
    taskId: "task:lease",
    sessionId: "worker-1",
    now: new Date(at.getTime() + 60_000),
  })
  assert.equal(renewed.ok, true, renewed.detail)
  assert.equal(renewed.value?.claim?.leaseExpiresAt, new Date(at.getTime() + 60_000 + 90 * 60_000).toISOString())
  assert.equal(renewed.value?.claim?.attempt, 1)
  assert.equal(renewed.value?.claim?.claimedAt, at.toISOString())

  // A renewal that asks for a shorter lease does not shorten the one it replaces.
  const shortened = await engine.renewLease({
    taskId: "task:lease",
    sessionId: "worker-1",
    leaseMs: 5 * 60_000,
    now: new Date(at.getTime() + 120_000),
  })
  assert.equal(shortened.ok, true, shortened.detail)
  assert.equal(
    shortened.value?.claim?.leaseExpiresAt,
    new Date(at.getTime() + 60_000 + 90 * 60_000).toISOString(),
    "a renewal that asks for less time must not shorten the lease",
  )
})

test("the engine refuses a lease length that is not a positive number of minutes", async () => {
  const engine = new WorkEngine(new MemoryStore())
  const at = new Date("2026-12-23T09:00:00.000Z")
  await engine.createTask({ id: "task:lease", title: "Lease length", project: "demo", now: at })

  for (const leaseMs of [0, -60_000]) {
    const claim = await engine.claimTask({ taskId: "task:lease", sessionId: "worker-1", leaseMs, now: at })
    assert.equal(claim.ok, false, `a lease of ${leaseMs} ms must be refused`)
    assert.equal(claim.reason, "invalid-target")
    assert.match(claim.detail ?? "", /positive number of minutes/)
  }
  assert.equal((await engine.getTask("task:lease"))?.claim, undefined)

  const claimed = await engine.claimTask({
    taskId: "task:lease",
    sessionId: "worker-1",
    leaseMs: 30 * 60_000,
    now: at,
  })
  assert.equal(claimed.ok, true, claimed.detail)

  // A renewal with a length that does not fit is refused, and the lease keeps the one it had.
  const renewed = await engine.renewLease({ taskId: "task:lease", sessionId: "worker-1", leaseMs: 0, now: at })
  assert.equal(renewed.ok, false)
  assert.equal(renewed.reason, "invalid-target")
  assert.equal(
    (await engine.getTask("task:lease"))?.claim?.leaseExpiresAt,
    new Date(at.getTime() + 30 * 60_000).toISOString(),
  )
})

test("rattorney task claim refuses an unusable --lease-min instead of taking the default", async () => {
  const store = new MemoryStore()
  const run = (...args: string[]) => runCliCapture(["task", ...args], store)

  const created = await run("create", "--project", "demo", "--title", "Lease flag")
  const { id } = parseMarkedJson(created.out) as { id: string }

  for (const args of [
    ["claim", id, "--session", "worker-1", "--lease-min", "0"],
    ["claim", id, "--session", "worker-1", "--lease-min=-5"],
    ["claim", id, "--session", "worker-1", "--lease-min", "abc"],
    ["claim", id, "--session", "worker-1", "--lease-min"],
  ]) {
    const invalid = await run(...args)
    assert.equal(invalid.code, 2, `expected exit 2 for ${args.join(" ")}`)
    assert.match(invalid.err, /--lease-min (must be a positive number|needs a number)/)
  }

  // The refused claims left the task unclaimed.
  const shown = parseMarkedJson((await run("show", id)).out) as { claim?: { sessionId: string } }
  assert.equal(shown.claim, undefined)

  // A claim with a usable length still lands.
  assert.equal((await run("claim", id, "--session", "worker-1", "--lease-min", "45")).code, 0)
})

test("rattorney task renew refuses other sessions, expired leases, closed tasks, and invalid flags", async () => {
  const store = new MemoryStore()
  const engine = new WorkEngine(store)
  const run = (...args: string[]) => runCliCapture(["task", ...args], store)

  const created = await run("create", "--project", "demo", "--title", "Lease boundaries")
  const { id } = parseMarkedJson(created.out) as { id: string }

  // Unclaimed task cannot be renewed.
  const unclaimed = await run("renew", id, "--session", "worker-1")
  assert.equal(unclaimed.code, 1)
  assert.match(unclaimed.err, /carries no claim/)

  assert.equal((await run("claim", id, "--session", "worker-1", "--lease-min", "30")).code, 0)

  // Invalid --lease-min values are refused with exit code 2.
  for (const args of [
    ["renew", id, "--session", "worker-1", "--lease-min", "0"],
    ["renew", id, "--session", "worker-1", "--lease-min=-5"],
    ["renew", id, "--session", "worker-1", "--lease-min", "abc"],
  ]) {
    const invalid = await run(...args)
    assert.equal(invalid.code, 2, `expected exit 2 for ${args.join(" ")}`)
    assert.match(invalid.err, /--lease-min must be a positive number/)
  }

  // Different session is fenced.
  const fenced = await run("renew", id, "--session", "worker-2", "--lease-min", "60")
  assert.equal(fenced.code, 1)
  assert.match(fenced.err, /claimed by session worker-1/)

  // Default --lease-min (omitted) succeeds and preserves attempt.
  const defaultRenew = await run("renew", id, "--session", "worker-1")
  assert.equal(defaultRenew.code, 0, defaultRenew.err)

  // Released/expired claim cannot be renewed.
  assert.equal((await run("release", id, "--session", "worker-1")).code, 0)
  const expired = await run("renew", id, "--session", "worker-1", "--lease-min", "60")
  assert.equal(expired.code, 1)
  assert.match(expired.err, /ran out at/)

  // Closed task cannot have its lease renewed even if its prior claim timestamp is still in the future.
  assert.equal((await run("claim", id, "--session", "worker-1", "--lease-min", "60")).code, 0)
  assert.equal((await run("close", id, "--session", "worker-1", "--resolution", "declined")).code, 0)
  const closedEngine = await engine.renewLease({ taskId: id, sessionId: "worker-1", leaseMs: 60 * 60_000 })
  assert.equal(closedEngine.ok, false)
  assert.equal(closedEngine.reason, "closed")
  const closedCli = await run("renew", id, "--session", "worker-1", "--lease-min", "60")
  assert.equal(closedCli.code, 1)
  assert.match(closedCli.err, /declined and its lease cannot be renewed/)
})
}

// --- task-revision.test.ts ---
{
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

test("TST-RAT-186, WF-RAT-06: changed code cannot inherit a pass from another delivery revision", async t => {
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
}
