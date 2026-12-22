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
