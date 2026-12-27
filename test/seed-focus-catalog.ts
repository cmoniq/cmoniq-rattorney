import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type FocusProfiles, writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"

/** The variables that lead a test to the focus state and to the tools of its own machine. */
export interface FocusMachineEnv {
  readonly CMONIQ_WORK_FOCUS_STATE_DIR: string
  readonly CMONIQ_TOOLS_FILE: string
}

/**
 * A machine without tools and without an ability catalog.
 *
 * A test that names no registry of the tools reads the one of the person who runs it, and then
 * answers differently on every machine.
 */
export function emptyFocusMachine(dir: string): FocusMachineEnv {
  return { CMONIQ_WORK_FOCUS_STATE_DIR: dir, CMONIQ_TOOLS_FILE: join(dir, "cmoniq-tools.json") }
}

/**
 * Publish an ability catalog the way a machine with rattorney and rizzstructions holds it.
 *
 * The published catalog counts only while rizzstructions is registered and enabled
 * (SRQ-AIA-013), so the registry of the tools lies beside the catalog.
 */
export function publishCatalog(
  dir: string,
  abilities: readonly string[],
  focusProfiles?: FocusProfiles,
): FocusMachineEnv {
  const env = emptyFocusMachine(dir)
  mkdirSync(dir, { recursive: true })
  writeAbilityCatalog(abilities, { ...env }, focusProfiles)
  const tools = {
    rattorney: { package: "@cmoniq/cmoniq-rattorney", enabled: true },
    rizzstructions: { package: "@cmoniq/cmoniq-rizzstructions", enabled: true },
  }
  writeFileSync(env.CMONIQ_TOOLS_FILE, JSON.stringify({ version: 1, tools }), "utf8")
  return env
}

const allocatedFocusDirs = new Set<string>()
let exitCleanupRegistered = false

function trackFocusDir(dir: string): void {
  allocatedFocusDirs.add(dir)
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    process.on("exit", () => {
      for (const candidate of allocatedFocusDirs) {
        rmSync(candidate, { recursive: true, force: true })
      }
    })
  }
}

/**
 * Seed an isolated ability catalog (with focus profiles) for batch-task tests without leaking
 * `abilities.json` into unrelated session-contract hook tests.
 *
 * When a `node:test` context `t` is supplied, restores `CMONIQ_WORK_FOCUS_STATE_DIR` and removes
 * the temporary directory as soon as the test finishes; module-level callers still clean up on
 * process exit.
 */
export function seedBatchFocusCatalog(t?: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-batch-focus-"))
  trackFocusDir(dir)
  const previous = process.env.CMONIQ_WORK_FOCUS_STATE_DIR
  process.env.CMONIQ_WORK_FOCUS_STATE_DIR = dir
  if (t) {
    t.after(() => {
      if (previous === undefined) delete process.env.CMONIQ_WORK_FOCUS_STATE_DIR
      else process.env.CMONIQ_WORK_FOCUS_STATE_DIR = previous
      allocatedFocusDirs.delete(dir)
      rmSync(dir, { recursive: true, force: true })
    })
  }
  writeAbilityCatalog(
    [
      "domain:general-development",
      "domain:testing-and-reliability",
      "skill:explore-and-archive",
      "skill:implement-features",
      "skill:repro-first-bugfix",
      "skill:test-design-and-boundaries",
      "skill:req-house-style",
      "skill:req-authoring-and-audit",
      "reminder:simplicity-first",
      "reminder:delete-superseded-code",
    ],
    { CMONIQ_WORK_FOCUS_STATE_DIR: dir },
    {
      explore: ["skill:explore-and-archive"],
      "batch-implement": [
        "domain:general-development",
        "domain:testing-and-reliability",
        "skill:implement-features",
        "reminder:simplicity-first",
        "reminder:delete-superseded-code",
      ],
      "batch-bugfix": [
        "domain:general-development",
        "domain:testing-and-reliability",
        "skill:repro-first-bugfix",
        "reminder:simplicity-first",
      ],
      "verify-and-test": ["domain:testing-and-reliability", "skill:test-design-and-boundaries"],
      "audit-srq": ["skill:req-house-style", "skill:req-authoring-and-audit"],
    },
  )
  return dir
}

/**
 * Create a scoped batch focus catalog pair (`setup` / `teardown`) for a `describe` suite block.
 *
 * Ensures `CMONIQ_WORK_FOCUS_STATE_DIR` is seeded only while that suite runs and restored cleanly
 * afterwards so unrelated test files sharing one process (`--test-isolation=none`) never observe
 * leaked focus state.
 */
export function createScopedBatchFocusCatalog(): {
  readonly setup: () => void
  readonly teardown: () => void
} {
  let previous: string | undefined
  let activeDir: string | undefined
  return {
    setup() {
      previous = process.env.CMONIQ_WORK_FOCUS_STATE_DIR
      activeDir = seedBatchFocusCatalog()
    },
    teardown() {
      if (previous === undefined) delete process.env.CMONIQ_WORK_FOCUS_STATE_DIR
      else process.env.CMONIQ_WORK_FOCUS_STATE_DIR = previous
      if (activeDir !== undefined) {
        allocatedFocusDirs.delete(activeDir)
        rmSync(activeDir, { recursive: true, force: true })
        activeDir = undefined
      }
    },
  }
}
