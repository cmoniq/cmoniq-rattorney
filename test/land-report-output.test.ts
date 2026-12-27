import assert from "node:assert/strict"
import test from "node:test"
import { landReportLines } from "../src/cli/land-report-output.js"
import { emptyLandResult, type LandResult } from "../src/land/land-result.js"
import type { LandOpenTaskWarning } from "../src/land/land-open-tasks.js"

/**
 * Proves SRQ-RAT-168: post-landing report suggests recording a handover note and starting a
 * fresh session whenever commits land, and omits the hint on zero-commit landings.
 */

function baseResult(commits: readonly string[]): LandResult {
  return {
    ...emptyLandResult({ dryRun: false }, [], ""),
    ok: true,
    published: commits.length > 0,
    upstream: "origin/main",
    baseSha: "1111111111111111111111111111111111111111",
    landedSha: "2222222222222222222222222222222222222222",
    commits: [...commits],
    landedRef: "refs/landed/session/demo/2026-12-27T01-00-00-000Z",
  }
}

function openTask(shortId: string, title: string): LandOpenTaskWarning {
  return {
    id: `task:${shortId}`,
    shortId,
    title,
    status: "ongoing",
    matchedBy: ["session"],
    verificationSummary: { total: 2, passed: 1, failed: 0, skipped: 0, pending: 1 },
    wayOut: [
      `rattorney task verify ${shortId} --index <n> --status passed`,
      `rattorney task close ${shortId}`,
    ],
  }
}

test("landReportLines suggests a handover note and fresh session when commits land", () => {
  const output = landReportLines({
    branch: "session/demo",
    base: "main",
    result: baseResult(["abcdef1234567890"]),
    remote: "origin",
    primary: "/repo",
    releaseLines: [],
  }).join("\n")

  assert.match(output, /start a fresh session/)
  assert.match(output, /rattorney task note <task-id> --kind handoff --text "<next steps>"/)
})

test("landReportLines fills the open task shortId in the handover hint when one task remains open", () => {
  const output = landReportLines({
    branch: "session/demo",
    base: "main",
    result: baseResult(["abcdef1234567890"]),
    remote: "origin",
    primary: "/repo",
    releaseLines: [],
    openTasks: [openTask("t-abc123", "Single remaining task")],
  }).join("\n")

  assert.match(output, /rattorney task note t-abc123 --kind handoff --text "<next steps>"/)
})

test("landReportLines uses placeholder when multiple open tasks remain", () => {
  const output = landReportLines({
    branch: "session/demo",
    base: "main",
    result: baseResult(["abcdef1234567890"]),
    remote: "origin",
    primary: "/repo",
    releaseLines: [],
    openTasks: [openTask("t-aaa111", "Task A"), openTask("t-bbb222", "Task B")],
  }).join("\n")

  assert.match(output, /rattorney task note <task-id> --kind handoff --text "<next steps>"/)
})

test("landReportLines omits the fresh-session hint when no commits landed", () => {
  const output = landReportLines({
    branch: "session/demo",
    base: "main",
    result: baseResult([]),
    remote: "origin",
    primary: "/repo",
    releaseLines: [],
  }).join("\n")

  assert.doesNotMatch(output, /start a fresh session/)
  assert.doesNotMatch(output, /rattorney task note/)
})
