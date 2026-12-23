import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"

/**
 * Seed an isolated ability catalog (with focus profiles) for batch-task tests without leaking
 * `abilities.json` into unrelated session-contract hook tests.
 */
export function seedBatchFocusCatalog(): string {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-batch-focus-"))
  process.env.CMONIQ_WORK_FOCUS_STATE_DIR = dir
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
