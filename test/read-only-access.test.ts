import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore, startRattorneyHttpServer, type RattorneyHttpServer } from "../src/index.js"

/**
 * The second, read-only access of the service.
 *
 * The access may read the ongoing work and nothing else: not the tools of the agent, not
 * the operations of the store, not the health of the store. The full access works exactly
 * as before, and a service without the new setting does not know the read-only access at
 * all - that is the way back to the old version.
 */

const SERVICE_TOKEN = "the-full-access-of-the-test"
const READ_TOKEN = "the-read-only-access-of-the-test"

/** Start the service on a free port of the loopback interface. */
async function startService(readToken?: string): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store: new MemoryStore(),
    token: SERVICE_TOKEN,
    ...(readToken ? { readToken } : {}),
    host: "127.0.0.1",
    port: 0,
    defaultSession: "ses_read_only_test",
  })
}

/** Call the service with one access. */
async function call(
  server: RattorneyHttpServer,
  path: string,
  options: { token?: string; method?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  if (options.body !== undefined) headers["Content-Type"] = "application/json"
  return await fetch(`${server.url}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
}

test("the read-only access reads the ongoing work", async () => {
  const server = await startService(READ_TOKEN)
  try {
    const res = await call(server, "/read/ongoing", { token: READ_TOKEN })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { generatedAt: string; records: unknown[] }
    assert.ok(Array.isArray(body.records))
    assert.match(body.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    await server.close()
  }
})

test("the read-only access is refused at the tools of the agent", async () => {
  const server = await startService(READ_TOKEN)
  try {
    const res = await call(server, "/mcp", {
      token: READ_TOKEN,
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    })
    assert.equal(res.status, 403)
  } finally {
    await server.close()
  }
})

test("the read-only access is refused at every operation of the store", async () => {
  const server = await startService(READ_TOKEN)
  try {
    const operations = ["listAllMessages", "putMessage", "listTasks", "listMemories", "getApprovalToken"]
    for (const op of operations) {
      const res = await call(server, `/store/${op}`, { token: READ_TOKEN, method: "POST", body: {} })
      assert.equal(res.status, 403, `${op} must be refused for the read-only access`)
    }
  } finally {
    await server.close()
  }
})

test("the read-only access is refused at the health of the store", async () => {
  const server = await startService(READ_TOKEN)
  try {
    const res = await call(server, "/health/store", { token: READ_TOKEN })
    assert.equal(res.status, 403)
  } finally {
    await server.close()
  }
})

test("a refusal names no access", async () => {
  const server = await startService(READ_TOKEN)
  try {
    const res = await call(server, "/store/listAllMessages", { token: READ_TOKEN, method: "POST", body: {} })
    const text = await res.text()
    assert.ok(!text.includes(READ_TOKEN), "the refusal must not carry the access")
    assert.ok(!text.includes(SERVICE_TOKEN), "the refusal must not carry the access")
  } finally {
    await server.close()
  }
})

test("the full access works as before", async () => {
  const server = await startService(READ_TOKEN)
  try {
    const mcp = await call(server, "/mcp", {
      token: SERVICE_TOKEN,
      method: "POST",
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    })
    assert.equal(mcp.status, 200)
    const store = await call(server, "/store/listAllMessages", { token: SERVICE_TOKEN, method: "POST", body: {} })
    assert.equal(store.status, 200)
    const health = await call(server, "/health/store", { token: SERVICE_TOKEN })
    assert.equal(health.status, 200)
    // The full access may read the ongoing work as well.
    const ongoing = await call(server, "/read/ongoing", { token: SERVICE_TOKEN })
    assert.equal(ongoing.status, 200)
  } finally {
    await server.close()
  }
})

test("without the new setting the service does not know the read-only access", async () => {
  const server = await startService()
  try {
    const res = await call(server, "/read/ongoing", { token: READ_TOKEN })
    assert.equal(res.status, 401)
    const mcp = await call(server, "/mcp", {
      token: SERVICE_TOKEN,
      method: "POST",
      body: { jsonrpc: "2.0", id: 3, method: "tools/list" },
    })
    assert.equal(mcp.status, 200)
  } finally {
    await server.close()
  }
})

test("a caller without an access is refused", async () => {
  const server = await startService(READ_TOKEN)
  try {
    assert.equal((await call(server, "/read/ongoing")).status, 401)
    assert.equal((await call(server, "/mcp", { method: "POST", body: {} })).status, 401)
    assert.equal((await call(server, "/store/listAllMessages", { method: "POST", body: {} })).status, 401)
  } finally {
    await server.close()
  }
})
