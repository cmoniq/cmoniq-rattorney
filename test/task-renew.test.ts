import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore } from "../src/index.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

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
