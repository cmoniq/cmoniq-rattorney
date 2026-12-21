import { BODY } from "./memory-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"

test("a refused memory write is an error, not a warning that reads like a result", async () => {
  // The MCP server: the refusal is a JSON-RPC error.
  const store = new MemoryStore()
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_mem",
    warn: () => {},
  }
  const call = async (args: Record<string, unknown>): Promise<JsonRpcResponse> =>
    (await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_memory", arguments: args } },
      deps,
    )) as JsonRpcResponse

  const first = await call({ body: BODY })
  assert.ok(first.result)

  const second = await call({ body: BODY })
  assert.equal(second.result, undefined)
  assert.match(second.error?.message ?? "", /already exists/)
  assert.equal(second.error?.code, -32001)
})
