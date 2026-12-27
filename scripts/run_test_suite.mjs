#!/usr/bin/env node
/**
 * Two-tier test suite runner for `@cmoniq/cmoniq-rattorney`.
 *
 * Splits compiled `dist/test/*.test.js` files into:
 * 1. In-process tier (`--test-isolation=none --test-concurrency=1`): runs all hermetic unit,
 *    store, hook, worktree, landing, UI, and in-process CLI test files in one shared Node
 *    process, eliminating ~90 redundant V8/ESM process boots and cutting peak RSS (~4x lower
 *    memory than 4 concurrent Node workers).
 * 2. Process-isolated tier (`--test-isolation=process`): runs only the small explicit set of
 *    suites that assert clean process boot env, spawn long-lived daemon/reload/signal child
 *    processes, replace the global logger for real archive checks, or run full Docker E2E.
 *
 * Delegates each tier to `../lib/run_tests.mjs` inside the `simon-workbench` monorepo
 * (preserving workstation `flock` slots, timeouts, `SIMON_TEST_CONCURRENCY`, and remote
 * test-pool offloading), and falls back directly to `node --test` in standalone checkouts.
 */

import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(SCRIPT_DIR, "..")
const DIST_TEST_DIR = join(PKG_ROOT, "dist", "test")
const WORKSPACE_RUN_TESTS = resolve(PKG_ROOT, "..", "lib", "run_tests.mjs")

/**
 * Minimal explicit set of compiled test basenames that require `--test-isolation=process`.
 * Every other `dist/test/*.test.js` runs in the shared in-process tier.
 */
export const PROCESS_ISOLATED_TESTS = new Set([
  // Full Docker CouchDB + real CLI binary + real git hooks E2E test.
  "e2e.test.js",
  // Replaces module-level logger and runs real CLI subprocess archive assertions.
  "logging.test.js",
  // Spawns multiple live MCP self-reload Node subprocesses with custom file watchers and stdio pipes.
  "mcp-cross-checkout.test.js",
  // Spawns a live `rattorney serve` HTTP daemon child process and tests shutdown signals.
  "remote.test.js",
  // Starts a top-level Docker CouchDB fixture in before()/after().
  "split-store.test.js",
  // Asserts that a fresh Node process starts without ambient host service env vars.
  "suite-setup.test.js",
  // Spawns nested process-tree child processes testing exit codes and keep-open signals.
  "ui-launch-portability.test.js",
])

const FALLBACK_ISOLATED_CONCURRENCY = 4

function parseArgs(argv) {
  const importFlags = []
  let mode = "all"
  let listOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--import") {
      if (i + 1 >= argv.length) {
        console.error("REFUSED: --import requires a module specifier.")
        process.exit(2)
      }
      importFlags.push("--import", argv[++i])
      continue
    }
    if (arg.startsWith("--import=")) {
      importFlags.push(arg)
      continue
    }
    if (arg === "--in-process-only") {
      mode = "in-process"
      continue
    }
    if (arg === "--isolated-only") {
      mode = "isolated"
      continue
    }
    if (arg === "--list") {
      listOnly = true
      continue
    }
    console.error(`REFUSED: unknown argument "${arg}".`)
    process.exit(2)
  }

  return { importFlags, mode, listOnly }
}

function collectTestFiles() {
  if (!existsSync(DIST_TEST_DIR)) {
    console.error(`REFUSED: compiled tests directory not found at ${DIST_TEST_DIR}. Run \`npm run build\` first.`)
    process.exit(1)
  }

  const all = readdirSync(DIST_TEST_DIR)
    .filter((name) => name.endsWith(".test.js"))
    .sort()

  const present = new Set(all)
  const missingIsolated = [...PROCESS_ISOLATED_TESTS].filter((name) => !present.has(name))
  if (missingIsolated.length > 0) {
    console.error(
      `REFUSED: PROCESS_ISOLATED_TESTS names missing compiled test file(s): ${missingIsolated.join(", ")}`,
    )
    process.exit(1)
  }

  const inProcess = []
  const isolated = []
  for (const name of all) {
    const rel = `dist/test/${name}`
    if (PROCESS_ISOLATED_TESTS.has(name)) isolated.push(rel)
    else inProcess.push(rel)
  }
  return { inProcess, isolated }
}

function runTier(label, nodeTestFlags, importFlags, files) {
  if (files.length === 0) return 0
  const useWorkspaceRunner = existsSync(WORKSPACE_RUN_TESTS)
  const fallbackConcurrency =
    !useWorkspaceRunner && !nodeTestFlags.some((f) => f.startsWith("--test-concurrency"))
      ? [`--test-concurrency=${FALLBACK_ISOLATED_CONCURRENCY}`]
      : []
  const args = useWorkspaceRunner
    ? [WORKSPACE_RUN_TESTS, ...nodeTestFlags, ...importFlags, ...files]
    : ["--test", ...nodeTestFlags, ...fallbackConcurrency, ...importFlags, ...files]

  process.stderr.write(`[rattorney:test] ${label}: ${files.length} file(s)\n`)
  const result = spawnSync(process.execPath, args, { cwd: PKG_ROOT, stdio: "inherit" })
  if (result.error) {
    console.error(`[rattorney:test] failed to spawn ${label}: ${result.error.message}`)
    return 1
  }
  return result.status ?? 1
}

function main() {
  const { importFlags, mode, listOnly } = parseArgs(process.argv.slice(2))
  const { inProcess, isolated } = collectTestFiles()

  if (listOnly) {
    process.stdout.write(`in-process (${inProcess.length}):\n`)
    for (const f of inProcess) process.stdout.write(`  - ${f}\n`)
    process.stdout.write(`isolated (${isolated.length}):\n`)
    for (const f of isolated) process.stdout.write(`  - ${f}\n`)
    return 0
  }

  if (mode === "all" || mode === "in-process") {
    const code = runTier(
      "in-process",
      ["--test-isolation=none", "--test-concurrency=1"],
      importFlags,
      inProcess,
    )
    if (code !== 0) return code
  }

  if (mode === "all" || mode === "isolated") {
    const code = runTier(
      "isolated",
      ["--test-isolation=process"],
      importFlags,
      isolated,
    )
    if (code !== 0) return code
  }

  return 0
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  process.exit(main())
}
