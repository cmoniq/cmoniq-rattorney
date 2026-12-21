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
