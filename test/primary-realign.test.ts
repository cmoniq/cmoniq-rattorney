import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  commitLocalWork,
  makeFixture,
  pushEquivalentCommit,
  pushFile,
  realign,
  refsOf,
  shaOf,
} from "./primary-helpers.js"

/**
 * Proves SRQ-RAT-164 — the realignment of the primary checkout.
 *
 * The cases are the cases of the realignment: the
 * report changes nothing, the realignment moves the local base branch onto the remote one and
 * keeps the replaced commits in a backup ref, and the uncommitted files of the primary
 * checkout survive it.
 */

test("the report without --apply changes nothing", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const before = shaOf(fixture.repo, "main")

  const { code, output } = await realign(fixture, ["primary", "realign"])

  assert.equal(code, 0)
  assert.match(output, /Every check passed/)
  assert.match(output, /Nothing was changed\./)
  assert.equal(shaOf(fixture.repo, "main"), before)
  assert.deepEqual(refsOf(fixture.repo, "refs/main-backup"), [])
})

test("the realignment moves the local base branch onto the remote one", async (t) => {
  const fixture = makeFixture(t)
  const localSha = commitLocalWork(fixture)
  pushEquivalentCommit(fixture)

  const { code, output } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 0)
  assert.match(output, /is now origin\/main/)
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.repo, "origin/main"))
  assert.notEqual(shaOf(fixture.repo, "main"), localSha)
})

test("the realignment keeps the replaced commits in a backup ref", async (t) => {
  const fixture = makeFixture(t)
  const localSha = commitLocalWork(fixture)
  pushEquivalentCommit(fixture)

  const { code } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 0)
  const backups = refsOf(fixture.repo, "refs/main-backup")
  assert.equal(backups.length, 1)
  const [ref, sha] = (backups[0] ?? "").split(" ")
  assert.match(ref ?? "", /^refs\/main-backup\/\d+-[0-9a-f]{9}$/)
  assert.equal(sha, localSha)
})

test("the uncommitted files survive the realignment", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  pushFile(fixture, "other.txt", "the other work\n")
  writeFileSync(join(fixture.repo, "base.txt"), "the modified content\n")
  writeFileSync(join(fixture.repo, "untracked.txt"), "the untracked content\n")

  const { code } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 0)
  assert.equal(readFileSync(join(fixture.repo, "base.txt"), "utf8"), "the modified content\n")
  assert.equal(readFileSync(join(fixture.repo, "untracked.txt"), "utf8"), "the untracked content\n")
  assert.equal(shaOf(fixture.repo, "main"), shaOf(fixture.repo, "origin/main"))
})

test("a path with a space and a line break keeps its content", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)
  const name = "a file with a space and a\nline break.txt"
  writeFileSync(join(fixture.repo, name), "the uncommitted work\n")

  const { code } = await realign(fixture, ["primary", "realign", "--apply"])

  assert.equal(code, 0)
  assert.equal(readFileSync(join(fixture.repo, name), "utf8"), "the uncommitted work\n")
})

test("the json output names every check", async (t) => {
  const fixture = makeFixture(t)
  commitLocalWork(fixture)
  pushEquivalentCommit(fixture)

  const { code, output } = await realign(fixture, ["primary", "realign", "--json"])

  assert.equal(code, 0)
  const report = JSON.parse(output) as {
    apply: boolean
    checks: Array<{ name: string; ok: boolean }>
    applied: boolean
  }
  assert.equal(report.apply, false)
  assert.equal(report.applied, false)
  assert.deepEqual(
    report.checks.map((check) => check.name),
    ["ahead", "cherry", "index", "operation"],
  )
  assert.ok(report.checks.every((check) => check.ok))
})
