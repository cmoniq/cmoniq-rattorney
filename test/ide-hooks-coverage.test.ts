import test from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { type AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOpenCodeAdapter, runHook } from "@cmoniq/cmoniq-ide-adapter"
import {
  createDefaultReadBudgetTool,
  createDefaultSessionContractTool,
} from "../src/index.js"

/**
 * The hooks the registry of the tools of the machine names.
 *
 * The registry holds `createDefaultSessionContractTool` and `createDefaultReadBudgetTool` for
 * rattorney; the IDE adapter loads them by that name and drives them with the events of the
 * IDE. The hooks have to cover what the OpenCode adapter of rattorney does on the events:
 * the contract gate and its refusals, the publication of the contract state to
 * rizzstructions, and the read budget.
 */

const SESSION = "ses_ide_hooks"

/** The events of an OpenCode session, in the shape the IDE delivers them. */
function promptEvent(text: string): unknown {
  return { kind: "prompt", payload: { sessionID: SESSION, prompt: { text } } }
}

function toolEvent(tool: string, input: Record<string, unknown>): unknown {
  return { kind: "tool.before", payload: { sessionID: SESSION, tool, input } }
}

/** The reason of a refusal of the hook. */
async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
    return ""
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

test("the hooks the registry names cover the gate, the refusals, the publication and the read budget", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-ide-hooks-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // The service that receives the state of the contract.
  const published: Array<{ path: string; body: Record<string, unknown> }> = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk) => chunks.push(chunk as Buffer))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      published.push({ path: req.url ?? "", body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} })
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const port = (server.address() as AddressInfo).port

  // The machine the hooks run in: its own configuration, its own store, its own state.
  const stateDir = join(tmp, "rizzstructions")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${port}` }), "utf8")
  const previousEnv = { ...process.env }
  Object.assign(process.env, {
    RATTORNEY_CONFIG_DIR: join(tmp, "config"),
    RATTORNEY_STORE_BACKEND: "local",
    RATTORNEY_SQLITE_PATH: join(tmp, "store.sqlite"),
    RATTORNEY_READ_BUDGET_DIR: join(tmp, "read-budget"),
    RATTORNEY_REQUIREMENT_SEARCH_DIR: join(tmp, "requirement-search"),
    RIZZSTRUCTIONS_STATE_DIR: stateDir,
  })
  t.after(() => {
    process.env = previousEnv
  })

  const contractHook = createDefaultSessionContractTool()
  const readBudgetHook = createDefaultReadBudgetTool()
  const adapter = createOpenCodeAdapter(
    { session: { synthetic: async () => {} }, permission: { assert: async () => {} } },
    { cwd: process.cwd() },
  )

  // 1. The prompt of Simon is recorded, and the state of the contract is published.
  await runHook({ adapter, tools: [contractHook], payload: promptEvent("Simon wants the notes.") })
  assert.ok(published.length > 0, "the state of the contract is published to the service")
  assert.ok(
    published.some((entry) => JSON.stringify(entry.body).includes(SESSION)),
    "the publication names the session",
  )

  // 2. The gate refuses a write that arrives before the reading, and the refusal names
  //    the way out and the session the call has to use.
  const refusal = await refusalOf(() =>
    runHook({
      adapter,
      tools: [contractHook],
      payload: toolEvent("write", { filePath: join(process.cwd(), "notes.txt") }),
    }),
  )
  assert.match(refusal, /read_request/, "the refusal names the way out")
  assert.match(refusal, new RegExp(SESSION), "the refusal names the session of the call")

  // 3. The read budget counts the reads of the turn and refuses the ones past the limit.
  let readRefusal = ""
  for (let attempt = 0; attempt < 12 && !readRefusal; attempt++) {
    readRefusal = await refusalOf(() =>
      runHook({
        adapter,
        tools: [readBudgetHook],
        payload: toolEvent("read", { filePath: join(process.cwd(), "notes.txt") }),
      }),
    )
  }
  assert.match(readRefusal, /read is not allowed|REFUSED/, "the reads past the limit are refused")
})
