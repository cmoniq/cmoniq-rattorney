import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { setCmoniqToolUi } from "@cmoniq/cmoniq-config"
import { runUiCommand } from "../src/cli/ui-command.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { resolveSiblingCockpits } from "../src/ui/cockpit-links.js"
import { startRattorneyUiServer } from "../src/ui/server.js"

describe("rattorney UI sibling cockpit discovery", () => {
  it("reads validated sibling uiUrls from cmoniq-tools.json and omits unsafe overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-cockpits-"))
    const toolsFile = join(dir, "cmoniq-tools.json")
    writeFileSync(
      toolsFile,
      JSON.stringify({
        version: 1,
        tools: {
          reqcoon: { uiUrl: "http://127.0.0.1:4173/" },
          rizzstructions: { uiUrl: "http://127.0.0.1:4174/" },
          wotter: { uiUrl: "http://127.0.0.1:4176" },
        },
      }),
      "utf8",
    )
    try {
      const env = { ...process.env, CMONIQ_TOOLS_FILE: toolsFile }
      assert.deepEqual(resolveSiblingCockpits({}, env), {
        reqcoon: "http://127.0.0.1:4173",
        rizzstructions: "http://127.0.0.1:4174",
        wotter: "http://127.0.0.1:4176",
      })
      assert.deepEqual(
        resolveSiblingCockpits({ reqcoon: "javascript:alert(1)", rizzstructions: "https://studio.example.test/" }, env),
        {
          reqcoon: "http://127.0.0.1:4173",
          rizzstructions: "https://studio.example.test",
          wotter: "http://127.0.0.1:4176",
        },
      )
      assert.deepEqual(resolveSiblingCockpits({}, { CMONIQ_TOOLS_FILE: join(dir, "missing.json") }), {})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("includes discovered sibling cockpits in GET /api/tasks and GET /api/tasks/:id", async () => {
    const store = new MemoryStore()
    await store.init()
    const engine = new WorkEngine(store)
    const created = await engine.createTask({
      project: "rattorney",
      title: "Linked task",
      status: "open",
      requirements: [{ project: "rattorney", srqs: ["SRQ-RAT-014"] }],
    })
    assert.equal(created.ok, true)

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      cockpits: {
        reqcoon: "http://127.0.0.1:4173/",
        rizzstructions: "http://127.0.0.1:4174/",
      },
      env: { CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json" },
    })

    try {
      const listRes = await fetch(`${server.url}api/tasks`)
      assert.equal(listRes.status, 200)
      const listPayload = (await listRes.json()) as { cockpits?: Record<string, string> }
      assert.deepEqual(listPayload.cockpits, {
        reqcoon: "http://127.0.0.1:4173",
        rizzstructions: "http://127.0.0.1:4174",
      })

      const detailRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(created.value!.id)}`)
      assert.equal(detailRes.status, 200)
      const detailPayload = (await detailRes.json()) as { cockpits?: Record<string, string> }
      assert.deepEqual(detailPayload.cockpits, {
        reqcoon: "http://127.0.0.1:4173",
        rizzstructions: "http://127.0.0.1:4174",
      })
    } finally {
      await server.close()
    }
  })

  it("dynamically expands and shrinks GET /api/cockpits as sibling UIs start and stop, and reuses running UI on rattorney ui", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-live-cockpits-"))
    const toolsFile = join(dir, "cmoniq-tools.json")
    const env = { ...process.env, CMONIQ_TOOLS_FILE: toolsFile }

    const sibling = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: true, service: "reqcoon" }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => sibling.listen(0, "127.0.0.1", () => resolve()))
    const closeSibling = async () => {
      if (!sibling.listening) return
      await new Promise<void>((resolve) => {
        sibling.closeAllConnections?.()
        sibling.close(() => resolve())
      })
    }
    let server: Awaited<ReturnType<typeof startRattorneyUiServer>> | undefined

    try {
      const sibPort = (sibling.address() as { port: number }).port
      const sibUrl = `http://127.0.0.1:${sibPort}`

      const store = new MemoryStore()
      await store.init()
      server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0, env })

      // Initially empty registry -> 0 live siblings.
      const emptyPayload = (await (await fetch(`${server.url}api/cockpits?refresh=1`)).json()) as {
        available: Array<{ tool: string; label: string; url: string }>
      }
      assert.deepEqual(emptyPayload.available, [])

      // Register live sibling -> auto-expands immediately on refresh.
      setCmoniqToolUi(toolsFile, "reqcoon", {
        uiUrl: sibUrl,
        uiLabel: "Reqcoon Cockpit",
        uiHealthPath: "/healthz",
      })
      const expandedPayload = (await (await fetch(`${server.url}api/cockpits?refresh=1`)).json()) as {
        available: Array<{ tool: string; label: string; url: string }>
      }
      assert.deepEqual(expandedPayload.available, [
        { tool: "reqcoon", label: "Reqcoon Cockpit", url: sibUrl },
      ])

      // Stop sibling -> auto-shrinks back to 0 on refresh.
      await closeSibling()
      const shrunkPayload = (await (await fetch(`${server.url}api/cockpits?refresh=1`)).json()) as {
        available: Array<{ tool: string; label: string; url: string }>
      }
      assert.deepEqual(shrunkPayload.available, [])

      // Interactive `rattorney ui` detects the running server and opens it in browser instead of EADDRINUSE.
      const opened: string[] = []
      const code = await runUiCommand(["--port", String(server.port)], {
        store,
        env,
        openBrowser: (url) => opened.push(url),
      })
      assert.equal(code, 0)
      assert.deepEqual(opened, [server.url])
    } finally {
      await closeSibling()
      await server?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
