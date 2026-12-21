import assert from "node:assert/strict"
import test from "node:test"
import { askCommandSource } from "../src/land/land-pipeline-command.js"
import { askForgeSource } from "../src/land/land-pipeline-forge.js"
import { forgeFixture } from "./land-pipeline-helpers.js"

/**
 * Proves SRQ-RAT-166 - the two sources of the status of a commit.
 *
 * The command of the repository and the commit status of the forge answer the same way: a
 * success, a failure, a status that is neither a success nor a failure, and no answer at
 * all. A source that does not answer is never a success.
 */

/** What a source needs to know about a commit. */
const BASE = {
  commit: "abc123",
  context: "build",
  repository: "simon/simon_ide",
  timeoutMs: 5000,
}

test("TST-RAT-166: the command source answers with the state it prints", async () => {
  const success = await askCommandSource({ ...BASE, command: "printf 'success\\n'" })
  assert.equal(success?.state, "success")

  const failure = await askCommandSource({ ...BASE, command: "printf 'failure\\nthe build broke\\n'" })
  assert.equal(failure?.state, "failure")
  assert.equal(failure?.reason, "the build broke")

  const neither = await askCommandSource({ ...BASE, command: "printf 'weird\\n'" })
  assert.equal(neither?.state, "weird")

  const noAnswer = await askCommandSource({ ...BASE, command: "exit 3" })
  assert.equal(noAnswer, undefined)

  const silent = await askCommandSource({ ...BASE, command: "true" })
  assert.equal(silent, undefined)
})

test("TST-RAT-166: the command of the repository carries the commit and the context", async () => {
  const answer = await askCommandSource({
    ...BASE,
    command: "printf '%s %s' '{commit}' '{context}'",
  })
  assert.equal(answer?.state, "abc123 build")
})

test("TST-RAT-166: the forge source answers with the status of the commit", async () => {
  const success = await forgeFixture({
    status: 200,
    body: JSON.stringify({
      state: "success",
      statuses: [{ context: "build", status: "success", description: "" }],
    }),
  })
  try {
    const answer = await askForgeSource({
      ...BASE,
      url: `${success.url}/api/v1/repos/{owner}/{name}/commits/{commit}/status`,
      tokenEnv: "",
      env: {},
    })
    assert.equal(answer?.state, "success")
    assert.match(
      success.asked[0] ?? "",
      /\/api\/v1\/repos\/simon\/simon_ide\/commits\/abc123\/status/,
    )
  } finally {
    await success.close()
  }

  const failure = await forgeFixture({
    status: 200,
    body: JSON.stringify({
      state: "failure",
      statuses: [{ context: "build", status: "failure", description: "the build broke" }],
    }),
  })
  try {
    const answer = await askForgeSource({
      ...BASE,
      url: `${failure.url}/status`,
      tokenEnv: "",
      env: {},
    })
    assert.equal(answer?.state, "failure")
    assert.equal(answer?.reason, "the build broke")
  } finally {
    await failure.close()
  }

  const neither = await forgeFixture({
    status: 200,
    body: JSON.stringify({
      state: "weird",
      statuses: [{ context: "build", status: "weird", description: "" }],
    }),
  })
  try {
    const answer = await askForgeSource({
      ...BASE,
      url: `${neither.url}/status`,
      tokenEnv: "",
      env: {},
    })
    assert.equal(answer?.state, "weird")
  } finally {
    await neither.close()
  }

  const refused = await forgeFixture({ status: 500, body: "{}" })
  try {
    const answer = await askForgeSource({
      ...BASE,
      url: `${refused.url}/status`,
      tokenEnv: "",
      env: {},
    })
    assert.equal(answer, undefined)
  } finally {
    await refused.close()
  }

  const silent = await forgeFixture({
    status: 200,
    body: JSON.stringify({ state: "success", statuses: [] }),
  })
  try {
    const answer = await askForgeSource({
      ...BASE,
      url: `${silent.url}/status`,
      tokenEnv: "",
      env: {},
    })
    assert.equal(answer, undefined)
  } finally {
    await silent.close()
  }
})

test("TST-RAT-166: a forge whose token is missing has no answer", async () => {
  const forge = await forgeFixture({
    status: 200,
    body: JSON.stringify({ statuses: [{ context: "build", status: "success" }] }),
  })
  try {
    const answer = await askForgeSource({
      ...BASE,
      url: `${forge.url}/status`,
      tokenEnv: "A_TOKEN_THAT_IS_NOT_SET",
      env: {},
    })
    assert.equal(answer, undefined)
  } finally {
    await forge.close()
  }
})
