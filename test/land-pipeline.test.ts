import assert from "node:assert/strict"
import test from "node:test"
import { pipelineLines } from "../src/land/land-pipeline-report.js"
import { waitForPipeline, type PipelineAnswer } from "../src/land/land-pipeline.js"
import { pipelineWaitOf } from "../src/land/land-pipeline-wait.js"

/**
 * Proves SRQ-RAT-166 - the wait of a landing for the status of the landed commit.
 *
 * The wait reports a success, a failure, an unknown status, no answer and the end of the
 * wait, and it never turns a source that does not answer into a success.
 */

/** The status the landing waits for. */
const CHECK = { context: "build", label: "the build", commitContains: "" }

/** Wait for one status with an answer that is given by the test. */
async function waitFor(
  answer: PipelineAnswer | undefined,
  waitSeconds = 0,
  pollSeconds = 0,
): Promise<Awaited<ReturnType<typeof waitForPipeline>>> {
  return waitForPipeline({
    checks: [CHECK],
    commit: "abc123",
    commitMessage: "the work",
    waitSeconds,
    pollSeconds,
    ask: async () => answer,
    sleep: async () => {},
  })
}

test("TST-RAT-166: the wait reports a success, a failure, an unknown status, no answer and the end of the wait", async () => {
  const success = await waitFor({ state: "success", reason: "" })
  assert.equal(success[0]?.state, "success")
  assert.equal(success[0]?.detail, "")

  const failure = await waitFor({ state: "failure", reason: "the build broke" })
  assert.equal(failure[0]?.state, "failure")
  assert.equal(failure[0]?.detail, "the build broke")

  const neither = await waitFor({ state: "weird", reason: "" })
  assert.equal(neither[0]?.state, "unknown")
  assert.match(neither[0]?.detail ?? "", /the source named the status 'weird'/)

  const noAnswer = await waitFor(undefined)
  assert.equal(noAnswer[0]?.state, "unknown")
  assert.match(noAnswer[0]?.detail ?? "", /the source did not answer/)

  const ended = await waitFor({ state: "pending", reason: "" }, 2, 1)
  assert.equal(ended[0]?.state, "unknown")
  assert.equal(ended[0]?.waitedSeconds, 2)
  assert.match(ended[0]?.detail ?? "", /the pipeline is still running/)
})

test("TST-RAT-166: a reason that looks like a secret is not shown", async () => {
  const failure = await waitFor({ state: "failure", reason: "DEPLOY_TOKEN=abc123" })
  assert.equal(failure[0]?.state, "failure")
  assert.equal(failure[0]?.detail, "")
})

test("TST-RAT-166: a check that the commit does not ask for is not waited for", async () => {
  const asked: string[] = []
  const outcomes = await waitForPipeline({
    checks: [
      { context: "build", label: "the build", commitContains: "" },
      { context: "deploy", label: "the deployment", commitContains: "!:deploy" },
    ],
    commit: "abc123",
    commitMessage: "the work",
    waitSeconds: 0,
    pollSeconds: 0,
    ask: async (check) => {
      asked.push(check.context)
      return { state: "success", reason: "" }
    },
    sleep: async () => {},
  })
  assert.deepEqual(asked, ["build"])
  assert.equal(outcomes.length, 1)
})

test("TST-RAT-166: the report of the pipeline names the state of every status", () => {
  const lines = pipelineLines([
    { context: "build", label: "the build", state: "success", detail: "", waitedSeconds: 0 },
    {
      context: "deploy",
      label: "the deployment",
      state: "failure",
      detail: "the deployment broke",
      waitedSeconds: 4,
    },
    {
      context: "board",
      label: "the board",
      state: "unknown",
      detail: "the source did not answer",
      waitedSeconds: 60,
    },
  ])
  assert.match(lines[0] ?? "", /The pipeline: the build succeeded\./)
  assert.match(lines[1] ?? "", /WARNING: the pipeline failed: the deployment failed - the deployment broke\./)
  assert.match(lines[2] ?? "", /the state of the board is unknown - the source did not answer/)
})

test("TST-RAT-166: a repository without a pipeline configuration has no wait", () => {
  const wait = pipelineWaitOf({
    repoRoot: "/tmp/a-repository-that-does-not-exist",
    remote: "origin",
    env: { RATTORNEY_CONFIG_DIR: "/tmp/a-config-dir-that-does-not-exist" },
  })
  assert.equal(wait, undefined)
})
