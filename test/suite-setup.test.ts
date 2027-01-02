/**
 * Suite-level environment isolation (`test/suite-setup.ts`).
 *
 * Every test file runs with `--import ./dist/test/suite-setup.js`. These tests prove that
 * ambient host service variables — notably `RIZZSTRUCTIONS_STATE_DIR` (which otherwise takes
 * precedence over `XDG_STATE_HOME`), `RIZZSTRUCTIONS_SERVICE_URL`, `QUOTAPUS_REMOTE_URL`, and
 * `RATTORNEY_*` remote store variables — are cleared before any test runs, and that the
 * ambient `RATTORNEY_WORK_TOKEN` of a workstation does not narrow the command line of the
 * test run into the single-task work mode.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { isRizzstructionsActive } from "../src/adapters/contract-publisher.js"
import { maybeRunWorkTokenCli } from "../src/cli/task-work-mode.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import { MACHINE_SERVICE_ENV } from "./suite-setup.js"

const execFileAsync = promisify(execFile)

test("the running test process starts without ambient host service variables", () => {
  for (const name of MACHINE_SERVICE_ENV) {
    assert.equal(process.env[name], undefined, `${name} must be cleared before tests run`)
  }
  assert.equal(isRizzstructionsActive(process.env), false)
})

test("the running test process is not in the single-task work mode of an ambient work token", async () => {
  // A workstation that runs an isolated coding session carries RATTORNEY_WORK_TOKEN in its
  // environment. The CLI then answers only "task show|verify|focus-step|note" and refuses
  // every other command ("REFUSED: RATTORNEY_WORK_TOKEN is set without a remote rattorney
  // URL."), so a test run that inherits the token loses its own command line.
  const answer = await maybeRunWorkTokenCli({
    group: "commit",
    sub: undefined,
    rest: [],
    argv: [],
    features: DEFAULT_FEATURES,
    defaultMcpSession: "ses_suite_setup",
  })
  assert.equal(answer, undefined, "the ambient work token must not narrow the command line of the test run")
})

test("suite-setup strips poisoned RIZZSTRUCTIONS_STATE_DIR and service vars before publishing", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "rattorney-suite-setup-"))
  let trapHits = 0
  const trap = createServer((_req, res) => {
    trapHits += 1
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve))
  const trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`

  try {
    writeFileSync(
      join(scratch, "service.json"),
      JSON.stringify({ url: trapUrl, pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z" }),
    )

    const poisonedEnv: NodeJS.ProcessEnv = { ...process.env }
    for (const name of MACHINE_SERVICE_ENV) {
      poisonedEnv[name] = `http://service.example.invalid/${name.toLowerCase()}`
    }
    poisonedEnv.RIZZSTRUCTIONS_STATE_DIR = scratch
    poisonedEnv.RIZZSTRUCTIONS_SERVICE_URL = trapUrl

    const suiteSetupUrl = new URL("./suite-setup.js", import.meta.url).href
    const publisherUrl = new URL("../src/adapters/contract-publisher.js", import.meta.url).href
    const indexUrl = new URL("../src/index.js", import.meta.url).href
    const probeOutputPath = join(scratch, "probe-result.json")

    const probeScript = `
      import { writeFileSync } from "node:fs"
      const [probeOutputPath, suiteSetupUrl, publisherUrl, indexUrl] = process.argv.slice(1)
      const { MACHINE_SERVICE_ENV } = await import(suiteSetupUrl)
      const { isRizzstructionsActive, createContractPublisher } = await import(publisherUrl)
      const { MemoryStore, RequestContractEngine } = await import(indexUrl)

      const remainingEnv = MACHINE_SERVICE_ENV.filter((name) => process.env[name] !== undefined)
      const active = isRizzstructionsActive(process.env)

      const store = new MemoryStore()
      const engine = new RequestContractEngine(store)
      await engine.recordPrompt({ session: "ses_probe", prompt: "probe" })
      await createContractPublisher({ engine, store }).publish("ses_probe")

      writeFileSync(probeOutputPath, JSON.stringify({ remainingEnv, active }))
    `

    await execFileAsync(
      process.execPath,
      [
        "--import",
        suiteSetupUrl,
        "--input-type=module",
        "-e",
        probeScript,
        probeOutputPath,
        suiteSetupUrl,
        publisherUrl,
        indexUrl,
      ],
      { env: poisonedEnv, encoding: "utf8" },
    )

    const result = JSON.parse(readFileSync(probeOutputPath, "utf8")) as {
      remainingEnv: string[]
      active: boolean
    }
    assert.deepEqual(result.remainingEnv, [], "every ambient service variable must be removed")
    assert.equal(result.active, false, "live host RIZZSTRUCTIONS_STATE_DIR/service.json must not leak")
    assert.equal(trapHits, 0, "publisher must never reach the outer shell's rizzstructions service")
  } finally {
    await new Promise<void>((resolve) => trap.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  }
})
