/**
 * Boundary tests for `scripts/run_test_suite.mjs` and cached `cloneScratchRepo` fixtures.
 */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { cloneScratchRepo } from "./git-worktree-template.js"

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const RUN_SUITE_SCRIPT = join(PKG_ROOT, "scripts", "run_test_suite.mjs")

test("run_test_suite.mjs partitions every compiled rattorney test file cleanly between in-process and isolated tiers", () => {
  const listRes = spawnSync(process.execPath, [RUN_SUITE_SCRIPT, "--list"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  })
  assert.equal(listRes.status, 0, listRes.stderr)

  const inProcess: string[] = []
  const isolated: string[] = []
  let section: "in-process" | "isolated" | undefined
  for (const line of listRes.stdout.split(/\r?\n/)) {
    if (line.startsWith("in-process (")) section = "in-process"
    else if (line.startsWith("isolated (")) section = "isolated"
    else if (line.startsWith("  - ") && section) {
      const path = line.slice(4).trim()
      if (section === "in-process") inProcess.push(path)
      else isolated.push(path)
    }
  }

  const compiled = readdirSync(join(PKG_ROOT, "dist", "test"))
    .filter((name) => name.endsWith(".test.js"))
    .map((name) => `dist/test/${name}`)
    .sort()

  assert.equal(inProcess.length + isolated.length, compiled.length)
  assert.deepEqual([...inProcess, ...isolated].sort(), compiled)
  assert.equal(
    inProcess.some((file) => isolated.includes(file)),
    false,
    "in-process and isolated tiers must be disjoint",
  )
  assert.deepEqual(isolated, [
    "dist/test/e2e.test.js",
    "dist/test/logging.test.js",
    "dist/test/mcp-cross-checkout.test.js",
    "dist/test/remote.test.js",
    "dist/test/split-store.test.js",
    "dist/test/suite-setup.test.js",
    "dist/test/ui-launch-portability.test.js",
  ])
})

test("run_test_suite.mjs refuses unknown flags and missing --import value with exit code 2", () => {
  const unknown = spawnSync(process.execPath, [RUN_SUITE_SCRIPT, "--unknown-flag"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /REFUSED:.*--unknown-flag/)

  const missingImport = spawnSync(process.execPath, [RUN_SUITE_SCRIPT, "--import"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  })
  assert.equal(missingImport.status, 2)
  assert.match(missingImport.stderr, /REFUSED:.*--import/)
})

test("cloneScratchRepo produces independent single-commit git repositories without cross-repo leakage", (t) => {
  const a = cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-clone-a-")))
  const b = cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-clone-b-")))
  t.after(() => {
    rmSync(a, { recursive: true, force: true })
    rmSync(b, { recursive: true, force: true })
  })

  writeFileSync(join(a, "only-in-a.txt"), "alpha\n", "utf8")
  assert.equal(existsSync(join(b, "only-in-a.txt")), false)
  assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: a, encoding: "utf8" }).trim(), "main")
  assert.equal(execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: b, encoding: "utf8" }).trim(), "/dev/null")
})
