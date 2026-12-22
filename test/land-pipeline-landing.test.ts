import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { gitEnvironment } from "../src/core/git-environment.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { MemoryStore } from "../src/store/memory.js"
import {
  commitsOf,
  forgeFixture,
  land,
  makeFixture,
  writePipelineConfig,
} from "./land-pipeline-helpers.js"

/**
 * Proves SRQ-RAT-166 - the landing waits for the pipeline of the landed commit.
 *
 * The exit code of the landing is the same in every case - a failure of the pipeline is a
 * warning, not a refusal - and a landing that stays on this machine does not wait at all.
 */

/** One case of the status of the pipeline, with the answers of a command and of a forge. */
interface PipelineCase {
  readonly name: string
  readonly command: string
  readonly forge: { readonly status: number; readonly body: string }
  readonly expected: RegExp
  /** How long the landing waits; zero when the file names none. */
  readonly waitSeconds?: number
}

/** The cases of the status of the pipeline, each of them from a command and from a forge. */
const CASES: readonly PipelineCase[] = [
  {
    name: "the pipeline succeeds",
    command: "printf 'success\\n'",
    forge: {
      status: 200,
      body: JSON.stringify({ statuses: [{ context: "build", status: "success" }] }),
    },
    expected: /The pipeline: the build succeeded\./,
  },
  {
    name: "the pipeline fails",
    command: "printf 'failure\\nthe build broke\\n'",
    forge: {
      status: 200,
      body: JSON.stringify({
        statuses: [{ context: "build", status: "failure", description: "the build broke" }],
      }),
    },
    expected: /WARNING: the pipeline failed: the build failed - the build broke\./,
  },
  {
    name: "the source names a status that is neither a success nor a failure",
    command: "printf 'weird\\n'",
    forge: {
      status: 200,
      body: JSON.stringify({ statuses: [{ context: "build", status: "weird" }] }),
    },
    expected: /the source named the status 'weird'/,
  },
  {
    name: "the source does not answer",
    command: "exit 3",
    forge: { status: 500, body: "{}" },
    expected: /the source did not answer/,
  },
  {
    name: "the wait ends",
    command: "printf 'pending\\n'",
    forge: {
      status: 200,
      body: JSON.stringify({ statuses: [{ context: "build", status: "pending" }] }),
    },
    expected: /the pipeline is still running/,
    waitSeconds: 1,
  },
]

test("TST-RAT-166: the landing waits for the pipeline and its exit code is the same in every case", async (t) => {
  for (const source of ["command", "forge"] as const) {
    for (const testCase of CASES) {
      await t.test(`${source}: ${testCase.name}`, async (inner) => {
        const fixture = makeFixture(inner)
        const store = new MemoryStore()
        const forge = source === "forge" ? await forgeFixture(testCase.forge) : undefined
        try {
          writePipelineConfig(fixture, {
            wait_seconds: testCase.waitSeconds ?? 0,
            poll_seconds: 1,
            source:
              source === "command"
                ? { kind: "command", command: testCase.command }
                : { kind: "forge", url: `${forge?.url ?? ""}/status` },
            checks: [{ context: "build", label: "the build" }],
          })
          for (const sha of commitsOf(fixture)) {
            await gitRecordApprovedCommit(store, fixture.worktree, {
              sha,
              requestId: "req-pipeline",
              sessionId: "ses-pipeline",
            })
          }
          const result = await land(inner, fixture, store)
          assert.equal(result.code, 0, `the landing of "${testCase.name}" failed: ${result.out}`)
          assert.match(result.out, testCase.expected)
        } finally {
          await forge?.close()
        }
      })
    }
  }
})

test("TST-RAT-166: a repository that names no source does not wait", async (t) => {
  const fixture = makeFixture(t)
  const store = new MemoryStore()
  for (const sha of commitsOf(fixture)) {
    await gitRecordApprovedCommit(store, fixture.worktree, {
      sha,
      requestId: "req-pipeline",
      sessionId: "ses-pipeline",
    })
  }
  const result = await land(t, fixture, store)
  assert.equal(result.code, 0, result.out)
  assert.doesNotMatch(result.out, /The pipeline:/)
})

test("TST-RAT-166: a landing that stays on this machine does not wait", async (t) => {
  const fixture = makeFixture(t)
  const store = new MemoryStore()
  writePipelineConfig(fixture, {
    wait_seconds: 0,
    source: { kind: "command", command: "printf 'success'" },
    checks: [{ context: "build", label: "the build" }],
  })
  for (const sha of commitsOf(fixture)) {
    await gitRecordApprovedCommit(store, fixture.worktree, {
      sha,
      requestId: "req-pipeline",
      sessionId: "ses-pipeline",
    })
  }
  // A repository with no configured remote lands on local main: there is no pipeline to wait for.
  execFileSync("git", ["remote", "remove", "origin"], { cwd: fixture.repo, env: gitEnvironment() })
  const result = await land(t, fixture, store, ["land"])
  assert.equal(result.code, 0, result.out)
  assert.doesNotMatch(result.out, /The pipeline:/)
})
