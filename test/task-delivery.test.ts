import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore } from "../src/index.js"
import { runCliCapture, parseMarkedJson } from "./work-cli-helpers.js"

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

  const withHost = { ...base, host: "simon-desktop" }
  const saved = await save("worker-a", 1, { host: "simon-desktop" })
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
