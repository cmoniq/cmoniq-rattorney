import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import {
  clearRequirementHashCache,
  readRequirementTextHashes,
  readRequirementTextHashesAsync,
} from "../src/core/requirement-hashes.js"

function writeTempReqWorkspace(t: test.TestContext): { readonly root: string; readonly srqFile: string } {
  const root = mkdtempSync(join(tmpdir(), "rat-req-hashes-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projDir = join(root, "pkg")
  mkdirSync(join(root, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(projDir, ".specify", "system-requirements"), { recursive: true })
  const srqFile = join(projDir, ".specify", "system-requirements", "core.md")
  writeFileSync(
    srqFile,
    "| ID | Requirement | Verification | Serves | State |\n|---|---|---|---|---|\n| SRQ-FST-001 | Initial wording. | Test | UC-FST-001 | open |\n",
    "utf8",
  )
  writeFileSync(
    join(root, ".reqcoon", "projects", "fst.json"),
    JSON.stringify({
      system: { id: "fst", name: "fst", prefix: "FST", mode: "internal", root: "../../pkg" },
      links: [],
    }),
    "utf8",
  )
  return { root, srqFile }
}

test("readRequirementTextHashesAsync loads installed reqcoon in-process, caches by file stat, and invalidates on edit", async (t) => {
  clearRequirementHashCache()
  t.after(() => clearRequirementHashCache())

  const reqcoonCli = resolve(process.cwd(), "../reqcoon/dist/src/cli.js")
  if (!existsSync(reqcoonCli)) return

  const binDir = mkdtempSync(join(tmpdir(), "rat-reqcoon-bin-"))
  t.after(() => rmSync(binDir, { recursive: true, force: true }))
  symlinkSync(reqcoonCli, join(binDir, "reqcoon"))

  const { root, srqFile } = writeTempReqWorkspace(t)
  const env = { ...process.env, PATH: binDir }

  const first = await readRequirementTextHashesAsync(root, ["SRQ-FST-001"], env)
  assert.ok(first)
  const initialHash = first.get("SRQ-FST-001")
  assert.ok(initialHash && initialHash.length > 0)

  // Warm cache hit returns the exact same hash even when PATH is emptied.
  const cached = await readRequirementTextHashesAsync(root, ["SRQ-FST-001"], { PATH: "" })
  assert.equal(cached?.get("SRQ-FST-001"), initialHash)

  // Editing the requirement file changes stat signature and immediately invalidates the cache.
  writeFileSync(
    srqFile,
    "| ID | Requirement | Verification | Serves | State |\n|---|---|---|---|---|\n| SRQ-FST-001 | Revised wording with extra obligation. | Test | UC-FST-001 | open |\n",
    "utf8",
  )
  const refreshed = await readRequirementTextHashesAsync(root, ["SRQ-FST-001"], env)
  const updatedHash = refreshed?.get("SRQ-FST-001")
  assert.ok(updatedHash && updatedHash !== initialHash, "edited requirement must produce a new textHash immediately")
})

test("CLI fallback supports --hashes-only stubs, retries legacy CLIs without --hashes-only, and fails open when missing", async (t) => {
  clearRequirementHashCache()
  t.after(() => clearRequirementHashCache())

  const stubDir = mkdtempSync(join(tmpdir(), "rat-reqcoon-stub-"))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const prevPath = process.env.PATH
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  })

  // Stub that rejects --hashes-only (legacy reqcoon behavior) and answers plain `show --json`.
  const stub = join(stubDir, "reqcoon")
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      'for arg in "$@"; do if [ "$arg" = "--hashes-only" ]; then exit 2; fi; done',
      'printf \'{"items":[{"id":"SRQ-LEG-001","textHash":"legacyhash123"}]}\n\'',
    ].join("\n"),
    "utf8",
  )
  chmodSync(stub, 0o755)
  process.env.PATH = `${stubDir}:/usr/bin:/bin`

  const syncRes = readRequirementTextHashes("/tmp", ["SRQ-LEG-001"])
  assert.equal(syncRes?.get("SRQ-LEG-001"), "legacyhash123")

  const asyncRes = await readRequirementTextHashesAsync("/tmp", ["SRQ-LEG-001"])
  assert.equal(asyncRes?.get("SRQ-LEG-001"), "legacyhash123")

  // Empty PATH fails open cleanly with undefined.
  process.env.PATH = ""
  clearRequirementHashCache()
  assert.equal(await readRequirementTextHashesAsync("/tmp", ["SRQ-LEG-001"], { PATH: "" }), undefined)
})
