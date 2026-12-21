import { SERVICE_TOKEN, waitForListeningUrl } from "./remote-helpers.js"
import test from "node:test"
import assert from "node:assert/strict"
import {
  spawn,
} from "node:child_process"
import {
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("the serve command starts an authenticated service", async (t) => {
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-serve-config-")))
  const child = spawn(process.execPath, [cli, "serve", "--host", "127.0.0.1", "--port", "0"], {
    env: {
      ...process.env,
      RATTORNEY_STORE: "memory",
      RATTORNEY_API_TOKEN: SERVICE_TOKEN,
      RATTORNEY_CONFIG_DIR: configDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  t.after(() => {
    child.kill("SIGTERM")
    rmSync(configDir, { recursive: true, force: true })
  })

  const url = await waitForListeningUrl(child)

  // The liveness probe is open - a load balancer must not need the token to see the service.
  const health = await fetch(`${url}/health`)
  assert.equal(health.status, 200)
  const healthBody = (await health.json()) as { ok: boolean; service: string; store: { ok: boolean } }
  assert.equal(healthBody.ok, true)
  assert.equal(healthBody.service, "rattorney")
  assert.equal(healthBody.store.ok, true)

  // Everything else needs the bearer token.
  const mcpWithoutToken = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
  assert.equal(mcpWithoutToken.status, 401)
  const storeWithoutToken = await fetch(`${url}/store/listTasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  assert.equal(storeWithoutToken.status, 401)

  // With the token the service answers the MCP tools and the store operations.
  const mcp = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  })
  assert.equal(mcp.status, 200)
  const mcpBody = (await mcp.json()) as { jsonrpc: string; result: { tools: unknown[] } }
  assert.equal(mcpBody.jsonrpc, "2.0")
  assert.ok(mcpBody.result.tools.length > 0)

  const tasks = await fetch(`${url}/store/listTasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_TOKEN}` },
    body: "{}",
  })
  assert.equal(tasks.status, 200)
  assert.ok(Array.isArray(await tasks.json()))
})
