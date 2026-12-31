import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { gitEnvironment } from "../src/core/git-environment.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { askCommandSource } from "../src/land/land-pipeline-command.js"
import { askForgeSource } from "../src/land/land-pipeline-forge.js"
import { pipelineLines } from "../src/land/land-pipeline-report.js"
import { waitForPipeline, type PipelineAnswer } from "../src/land/land-pipeline.js"
import { pipelineWaitOf, repositoryOfRemoteUrl } from "../src/land/land-pipeline-wait.js"
import { MemoryStore } from "../src/store/memory.js"
import {
  commitsOf,
  forgeFixture,
  land,
  makeFixture,
  writePipelineConfig,
} from "./land-pipeline-helpers.js"

/**
 * Proves SRQ-RAT-166 / TST-RAT-166: waiting for post-landing pipeline status across
 * wait-state evaluation, command and forge sources, and real landing integration.
 */

const CHECK = { context: "build", label: "the build", commitContains: "" }

const SOURCE_BASE = {
  commit: "abc123",
  context: "build",
  repository: "cmoniq/workspace_ide",
  timeoutMs: 5000,
}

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

test("TST-RAT-166: wait reports success, failure, unknown status, no answer, timeout, redacts secrets, and formats lines", async () => {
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

  // Reasons that look like secrets are redacted.
  const secretFailure = await waitFor({ state: "failure", reason: "DEPLOY_TOKEN=abc123" })
  assert.equal(secretFailure[0]?.state, "failure")
  assert.equal(secretFailure[0]?.detail, "")

  // Checks whose commitContains marker is absent are skipped.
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

  const lines = pipelineLines([
    { context: "build", label: "the build", state: "success", detail: "", waitedSeconds: 0 },
    { context: "deploy", label: "the deployment", state: "failure", detail: "the deployment broke", waitedSeconds: 4 },
    { context: "board", label: "the remote server", state: "unknown", detail: "the source did not answer", waitedSeconds: 60 },
  ])
  assert.match(lines[0] ?? "", /The pipeline: the build succeeded\./)
  assert.match(lines[1] ?? "", /WARNING: the pipeline failed: the deployment failed - the deployment broke\./)
  assert.match(lines[2] ?? "", /the state of the remote server is unknown - the source did not answer/)

  const wait = pipelineWaitOf({
    repoRoot: "/tmp/a-repository-that-does-not-exist",
    remote: "origin",
    env: { RATTORNEY_CONFIG_DIR: "/tmp/a-config-dir-that-does-not-exist" },
  })
  assert.equal(wait, undefined)
})

test("TST-RAT-166: command source parses state, reason, placeholders, and missing answers", async () => {
  assert.equal((await askCommandSource({ ...SOURCE_BASE, command: "printf 'success\\n'" }))?.state, "success")

  const failure = await askCommandSource({ ...SOURCE_BASE, command: "printf 'failure\\nthe build broke\\n'" })
  assert.equal(failure?.state, "failure")
  assert.equal(failure?.reason, "the build broke")

  assert.equal((await askCommandSource({ ...SOURCE_BASE, command: "printf 'weird\\n'" }))?.state, "weird")
  assert.equal(await askCommandSource({ ...SOURCE_BASE, command: "exit 3" }), undefined)
  assert.equal(await askCommandSource({ ...SOURCE_BASE, command: "true" }), undefined)

  const templated = await askCommandSource({ ...SOURCE_BASE, command: "printf '%s %s' '{commit}' '{context}'" })
  assert.equal(templated?.state, "abc123 build")
})

test("TST-RAT-166: forge source parses commit status, errors, empty statuses, and missing token", async () => {
  const cases: Array<{
    status: number
    body: string
    path?: string
    tokenEnv?: string
    expectedState?: string
    expectedReason?: string
    expectUrl?: RegExp
  }> = [
    {
      status: 200,
      body: JSON.stringify({ state: "success", statuses: [{ context: "build", status: "success", description: "" }] }),
      path: "/api/v1/repos/{owner}/{name}/commits/{commit}/status",
      expectedState: "success",
      expectUrl: /\/api\/v1\/repos\/cmoniq\/workspace_ide\/commits\/abc123\/status/,
    },
    {
      status: 200,
      body: JSON.stringify({ state: "failure", statuses: [{ context: "build", status: "failure", description: "the build broke" }] }),
      expectedState: "failure",
      expectedReason: "the build broke",
    },
    {
      status: 200,
      body: JSON.stringify({ state: "weird", statuses: [{ context: "build", status: "weird", description: "" }] }),
      expectedState: "weird",
    },
    { status: 500, body: "{}" },
    { status: 200, body: JSON.stringify({ state: "success", statuses: [] }) },
    {
      status: 200,
      body: JSON.stringify({ statuses: [{ context: "build", status: "success" }] }),
      tokenEnv: "A_TOKEN_THAT_IS_NOT_SET",
    },
  ]

  for (const c of cases) {
    const forge = await forgeFixture({ status: c.status, body: c.body })
    try {
      const answer = await askForgeSource({
        ...SOURCE_BASE,
        url: `${forge.url}${c.path ?? "/status"}`,
        tokenEnv: c.tokenEnv ?? "",
        env: {},
      })
      if (c.expectedState === undefined) {
        assert.equal(answer, undefined)
      } else {
        assert.equal(answer?.state, c.expectedState)
        if (c.expectedReason !== undefined) assert.equal(answer?.reason, c.expectedReason)
        if (c.expectUrl) assert.match(forge.asked[0] ?? "", c.expectUrl)
      }
    } finally {
      await forge.close()
    }
  }
})

async function approveFixtureCommits(store: MemoryStore, fixture: ReturnType<typeof makeFixture>): Promise<void> {
  for (const sha of commitsOf(fixture)) {
    await gitRecordApprovedCommit(store, fixture.worktree, {
      sha,
      requestId: "req-pipeline",
      sessionId: "ses-pipeline",
    })
  }
}

test("TST-RAT-166: landing waits for command/forge pipeline and keeps exit 0 on success, failure warning, and no answer", async (t) => {
  // 1. Command source succeeding
  await t.test("command source success", async (inner) => {
    const fixture = makeFixture(inner)
    const store = new MemoryStore()
    writePipelineConfig(fixture, {
      wait_seconds: 0,
      poll_seconds: 1,
      source: { kind: "command", command: "printf 'success\\n'" },
      checks: [{ context: "build", label: "the build" }],
    })
    await approveFixtureCommits(store, fixture)
    const result = await land(inner, fixture, store)
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /The pipeline: the build succeeded\./)
  })

  // 2. Forge source failing -> exit 0 with warning (never refuses landing)
  await t.test("forge source failure warns without failing landing", async (inner) => {
    const fixture = makeFixture(inner)
    const store = new MemoryStore()
    const forge = await forgeFixture({
      status: 200,
      body: JSON.stringify({
        statuses: [{ context: "build", status: "failure", description: "the build broke" }],
      }),
    })
    try {
      writePipelineConfig(fixture, {
        wait_seconds: 0,
        poll_seconds: 1,
        source: { kind: "forge", url: `${forge.url}/status` },
        checks: [{ context: "build", label: "the build" }],
      })
      await approveFixtureCommits(store, fixture)
      const result = await land(inner, fixture, store)
      assert.equal(result.code, 0, result.out)
      assert.match(result.out, /WARNING: the pipeline failed: the build failed - the build broke\./)
    } finally {
      await forge.close()
    }
  })

  // 3. Unresponsive source -> exit 0 with unknown status warning
  await t.test("unresponsive command source warns without failing landing", async (inner) => {
    const fixture = makeFixture(inner)
    const store = new MemoryStore()
    writePipelineConfig(fixture, {
      wait_seconds: 0,
      poll_seconds: 1,
      source: { kind: "command", command: "exit 3" },
      checks: [{ context: "build", label: "the build" }],
    })
    await approveFixtureCommits(store, fixture)
    const result = await land(inner, fixture, store)
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /the source did not answer/)
  })
})

test("TST-RAT-166: landing skips pipeline wait when unconfigured or when landing stays local", async (t) => {
  const unconfigured = makeFixture(t)
  const store1 = new MemoryStore()
  await approveFixtureCommits(store1, unconfigured)
  const res1 = await land(t, unconfigured, store1)
  assert.equal(res1.code, 0, res1.out)
  assert.doesNotMatch(res1.out, /The pipeline:/)

  const localOnly = makeFixture(t)
  const store2 = new MemoryStore()
  writePipelineConfig(localOnly, {
    wait_seconds: 0,
    source: { kind: "command", command: "printf 'success'" },
    checks: [{ context: "build", label: "the build" }],
  })
  await approveFixtureCommits(store2, localOnly)
  execFileSync("git", ["remote", "remove", "origin"], { cwd: localOnly.repo, env: gitEnvironment() })
  const res2 = await land(t, localOnly, store2, ["land"])
  assert.equal(res2.code, 0, res2.out)
  assert.doesNotMatch(res2.out, /The pipeline:/)
})

test("repositoryOfRemoteUrl extracts owner/repo for HTTPS, ssh://, SCP, and local remotes", () => {
  const at = "@"
  const httpsWithAuth = ["https://", "demo-user", ":", "demo-pass", at, "github.com/cmoniq/rattorney.git/"].join("")
  const sshUrl = ["ssh://", "git", at, "forgejo.example:2222/alice/demo.git"].join("")
  const scpUrl = ["git", at, "github.com:cmoniq/rattorney.git"].join("")
  assert.equal(repositoryOfRemoteUrl("https://forgejo.example/alice/demo.git"), "alice/demo")
  assert.equal(repositoryOfRemoteUrl(httpsWithAuth), "cmoniq/rattorney")
  assert.equal(repositoryOfRemoteUrl("http://127.0.0.1:3000/org/tool"), "org/tool")
  assert.equal(repositoryOfRemoteUrl(sshUrl), "alice/demo")
  assert.equal(repositoryOfRemoteUrl(scpUrl), "cmoniq/rattorney")
  assert.equal(repositoryOfRemoteUrl("/tmp/fixtures/demo.git"), "fixtures/demo")
  assert.equal(repositoryOfRemoteUrl("https://github.com/only-one-segment.git"), "")
  assert.equal(repositoryOfRemoteUrl("bare-only.git"), "")
  assert.equal(repositoryOfRemoteUrl(""), "")
})
