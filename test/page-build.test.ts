/** The page build outside the workspace, where plain `tsc` also writes into `dist/page`. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const PACKAGE = fileURLToPath(new URL("../..", import.meta.url))
const TYPESCRIPT = dirname(createRequire(import.meta.url).resolve("typescript/package.json"))

function buildPageWith(strayFiles: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), "rattorney-page-build-"))
  try {
    const copy = join(root, "package")
    for (const name of ["scripts", "page", "design-system", "assets", "tsconfig.page.json", "package.json"]) {
      cpSync(join(PACKAGE, name), join(copy, name), { recursive: true })
    }
    mkdirSync(join(copy, "node_modules"))
    symlinkSync(TYPESCRIPT, join(copy, "node_modules", "typescript"), "dir")
    const target = join(copy, "dist", "page")
    mkdirSync(target, { recursive: true })
    for (const name of strayFiles) writeFileSync(join(target, name), "stray\n")
    const run = spawnSync(process.execPath, [join(copy, "scripts", "build_page.mjs")], { encoding: "utf8" })
    return { status: run.status, stderr: run.stderr, built: existsSync(target) ? readdirSync(target) : [] }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("the page build removes what the compiler wrote for a page module", () => {
  const result = buildPageWith(["types.d.ts", "types.js.map"])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.built.includes("types.js"))
  assert.deepEqual(result.built.filter((name) => name.endsWith(".d.ts") || name.endsWith(".js.map")), [])
})

test("the page build still refuses the files of a page module that no longer exists", () => {
  const result = buildPageWith(["removed-module.js", "removed-module.d.ts"])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /removed-module\.js/)
  assert.match(result.stderr, /removed-module\.d\.ts/)
})
