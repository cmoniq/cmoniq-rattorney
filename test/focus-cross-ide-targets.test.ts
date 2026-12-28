import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readFocus, writeSessionTargets } from "@cmoniq/cmoniq-ide-adapter"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  type RattorneyMcpDeps,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"
import { readActiveSessionTargets } from "../src/adapters/session-focus-gate.js"
import { publishCatalog } from "./seed-focus-catalog.js"

test("readActiveSessionTargets and read_request.focus preserve cross-IDE session targets without OpenCode harness files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-cross-ide-targets-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const session = "ses-claude-code-cross-ide"
  const machine = publishCatalog(
    dir,
    ["target:babel", "target:preact", "domain:testing-and-reliability"],
    {},
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...machine,
    XDG_STATE_HOME: join(dir, "empty-xdg-state"),
    RATTORNEY_CONTRACT_PUBLISH: "off",
  }

  // Simulate rizzstructions persisting an identified target for a Claude Code session.
  writeSessionTargets("claude-code/" + session, ["babel"], env)
  assert.deepEqual(readActiveSessionTargets(session, env), ["target:babel"])

  // Legacy OpenCode harness status merges cleanly without duplicating entries.
  const ocHarnessDir = join(dir, "empty-xdg-state", "opencode", "harness")
  mkdirSync(ocHarnessDir, { recursive: true })
  writeFileSync(
    join(ocHarnessDir, `${session}.json`),
    JSON.stringify({ target: { handbooks: ["babel", "preact"] } }),
    "utf8",
  )
  assert.deepEqual(readActiveSessionTargets(session, env), ["target:babel", "target:preact"])

  // Passing domain-only focus on read_request preserves cross-IDE active target:babel.
  const claudeOnlyEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_STATE_HOME: join(dir, "no-opencode-state"),
  }
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const work = new WorkEngine(store, undefined, { env: claudeOnlyEnv })
  const deps: RattorneyMcpDeps = { engine, store, work, defaultSession: session, env: claudeOnlyEnv, warn: () => {} }
  await engine.recordPrompt({ session, prompt: "Fix Babel import mode" })
  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session,
          focus: { abilities: ["domain:testing-and-reliability"] },
          requests: [
            {
              title: "Fix Babel mode",
              "requested-action": "Update validator and preset",
              "expected-result": "Tests pass",
            },
          ],
        },
      },
    },
    deps,
  )
  assert.ok(res && "result" in res)
  assert.deepEqual(readFocus(session, claudeOnlyEnv)?.abilities, [
    "target:babel",
    "domain:testing-and-reliability",
  ])
})
