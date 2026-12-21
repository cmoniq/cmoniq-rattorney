import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryStore, gitRecordApprovedCommit } from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

/** Run a git command in the scratch repository. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A scratch repository with one commit in it. */
function initScratchRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-ledger-")))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test User"])
  git(dir, ["config", "user.email", "test@localhost"])
  // The hooks of the machine must not run in the scratch repository.
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

test("the ledger entry of a commit names the request and the session it was approved under", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const sha = git(repo, ["rev-parse", "HEAD"]).trim()
  await gitRecordApprovedCommit(store, repo, { sha, requestId: "req-1", sessionId: "ses-1" })

  const result = await runCliCapture(["commit", "ledger-entry", "--sha", sha, "--repo", repo], store)

  assert.equal(result.code, 0)
  assert.match(result.out, /^request req-1$/m)
  assert.match(result.out, /^session ses-1$/m)
})

test("a commit the ledger does not hold is answered with the exit code 1 and no line", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const store = new MemoryStore()
  const sha = git(repo, ["rev-parse", "HEAD"]).trim()

  const result = await runCliCapture(["commit", "ledger-entry", "--sha", sha, "--repo", repo], store)

  assert.equal(result.code, 1)
  assert.equal(result.out, "")
  assert.equal(result.err, "")
})
