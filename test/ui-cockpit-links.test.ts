import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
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
})
