import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFocus, writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

const SESSION = "ses_focus_work_test"

/** The dependencies of the server - a memory store, never a socket. */
function makeDeps(): RattorneyMcpDeps {
  const store = new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: SESSION,
    warn: () => {},
  }
}

/** The state directory of the focus - a folder of the test, never the state of the machine. */
function useTempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "focus-work-"))
  process.env.CMONIQ_WORK_FOCUS_STATE_DIR = dir
  return dir
}

/** The text of the first content block of a tool result. */
function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return first.text ?? ""
}

test("the server offers the tool that names the work of the session when a catalog exists", async () => {
  const dir = useTempStateDir()
  writeAbilityCatalog(["domain:general-development"], { CMONIQ_WORK_FOCUS_STATE_DIR: dir })
  const deps = makeDeps()
  const list = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  assert.ok(list)
  const tools = (list.result as { tools: Array<{ name: string }> }).tools
  assert.ok(tools.some((tool) => tool.name === "focus_work"))
})

test("the tool sets the focus of the session", async () => {
  const dir = useTempStateDir()
  const deps = makeDeps()
  writeAbilityCatalog(["domain:general-development"], { CMONIQ_WORK_FOCUS_STATE_DIR: dir })

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "focus_work", arguments: { session: SESSION, abilities: ["domain:general-development"] } },
    },
    deps,
  )
  assert.ok(res)
  assert.match(toolText(res), /domain:general-development/)
  const focus = readFocus(SESSION, { CMONIQ_WORK_FOCUS_STATE_DIR: dir })
  assert.deepEqual(focus?.abilities, ["domain:general-development"])
})

test("the tool refuses a name that the catalog does not hold", async () => {
  const dir = useTempStateDir()
  const deps = makeDeps()
  writeAbilityCatalog(["domain:general-development"], { CMONIQ_WORK_FOCUS_STATE_DIR: dir })

  const res = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "focus_work", arguments: { session: SESSION, abilities: ["domain:made-up"] } },
    },
    deps,
  )
  assert.ok(res)
  assert.match(toolText(res), /do not exist/)
  const focus = readFocus(SESSION, { CMONIQ_WORK_FOCUS_STATE_DIR: dir })
  assert.equal(focus, undefined)
})
