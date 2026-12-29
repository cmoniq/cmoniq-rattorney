import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setCmoniqToolUi } from "@cmoniq/cmoniq-config"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import { parseMarkedJson } from "./work-cli-helpers.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

function firstText(res: JsonRpcResponse | null): string {
  assert.ok(res)
  const content = (res.result as { content?: Array<{ type: string; text?: string }> })?.content
  assert.ok(content?.[0]?.text)
  return content[0].text
}

describe("rattorney MCP uiLink handoffs (T4)", () => {
  it("returns structured uiLink on create_task, report_incident, and clarify_request when registered, and omits when absent", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-uilink-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const toolsFile = join(dir, "cmoniq-tools.json")
    const absentEnv = { CMONIQ_TOOLS_FILE: join(dir, "missing.json") }
    const registeredEnv = { CMONIQ_TOOLS_FILE: toolsFile }

    setCmoniqToolUi(toolsFile, "rattorney", {
      uiUrl: "http://127.0.0.1:4175/",
      uiLabel: "rattorney Cockpit",
      uiHealthPath: "/healthz",
    })

    const makeDeps = (env: NodeJS.ProcessEnv, session: string): RattorneyMcpDeps => {
      const store = new MemoryStore()
      return {
        engine: new RequestContractEngine(store),
        store,
        work: new WorkEngine(store),
        defaultSession: session,
        env,
        warn: () => {},
      }
    }

    // 1. Registered: create_task, report_incident, clarify_request all carry uiLink
    const depsReg = makeDeps(registeredEnv, "ses-uilink-reg")
    await depsReg.store.init()
    const createdRes = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_task", arguments: { project: "rattorney", title: "Inspect pane", status: "open" } },
      },
      depsReg,
    )
    const created = parseMarkedJson(firstText(createdRes)) as {
      shortId: string
      uiLink?: { tool: string; label: string; url: string; moment?: string }
    }
    assert.equal(created.uiLink?.tool, "rattorney")
    assert.equal(created.uiLink?.moment, "task-created")
    assert.equal(created.uiLink?.url, `http://127.0.0.1:4175/?task=${created.shortId}&embed=pane`)

    const incRes = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "report_incident", arguments: { project: "rattorney", title: "Hook timeout", severity: "high" } },
      },
      depsReg,
    )
    const inc = JSON.parse(firstText(incRes)) as {
      id: string
      uiLink?: { tool: string; label: string; url: string; moment?: string }
    }
    assert.equal(inc.uiLink?.tool, "rattorney")
    assert.equal(inc.uiLink?.moment, "incident-reported")
    assert.equal(
      inc.uiLink?.url,
      `http://127.0.0.1:4175/?incident=${encodeURIComponent(inc.id)}&embed=pane`,
    )

    await depsReg.engine.recordPrompt({ session: "ses-uilink-reg", prompt: "Fix ambiguous flag" })
    await depsReg.engine.recordReading({
      session: "ses-uilink-reg",
      requests: [{ "requested-action": "Fix flag", "expected-result": "Flag parses" }],
    })
    const clarifyRes = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "clarify_request",
          arguments: { session: "ses-uilink-reg", question: "Should --quiet suppress JSON?" },
        },
      },
      depsReg,
    )
    const clarifyLines = firstText(clarifyRes).trim().split("\n")
    const ackLine = clarifyLines.find((line) => line.startsWith("{"))
    assert.ok(ackLine, "clarify_request emits JSON acknowledgement line")
    const clarifyAck = JSON.parse(ackLine) as {
      uiLink?: { tool: string; label: string; url: string; moment?: string }
    }
    assert.equal(clarifyAck.uiLink?.tool, "rattorney")
    assert.equal(clarifyAck.uiLink?.moment, "clarification-requested")
    assert.equal(clarifyAck.uiLink?.url, "http://127.0.0.1:4175/?session=ses-uilink-reg&embed=pane")

    // 2. Unregistered: uiLink is absent (undefined) across all three tools
    const depsAbs = makeDeps(absentEnv, "ses-uilink-abs")
    await depsAbs.store.init()
    const createdAbs = parseMarkedJson(
      firstText(
        await handleRattorneyMcpRequest(
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "create_task", arguments: { project: "rattorney", title: "Offline task", status: "open" } },
          },
          depsAbs,
        ),
      ),
    ) as { uiLink?: unknown }
    assert.equal(createdAbs.uiLink, undefined)

    const incAbs = JSON.parse(
      firstText(
        await handleRattorneyMcpRequest(
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "report_incident", arguments: { project: "rattorney", title: "Offline inc", severity: "low" } },
          },
          depsAbs,
        ),
      ),
    ) as { uiLink?: unknown }
    assert.equal(incAbs.uiLink, undefined)

    await depsAbs.engine.recordPrompt({ session: "ses-uilink-abs", prompt: "Offline question" })
    await depsAbs.engine.recordReading({
      session: "ses-uilink-abs",
      requests: [{ "requested-action": "Ask", "expected-result": "Answered" }],
    })
    const clarifyAbsLines = firstText(
      await handleRattorneyMcpRequest(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "clarify_request",
            arguments: { session: "ses-uilink-abs", question: "Pick A or B?" },
          },
        },
        depsAbs,
      ),
    )
      .trim()
      .split("\n")
    const clarifyAbsAck = JSON.parse(clarifyAbsLines.find((line) => line.startsWith("{")) ?? "{}") as {
      uiLink?: unknown
    }
    assert.equal(clarifyAbsAck.uiLink, undefined)
  })
})

describe("rattorney UI ?embed=pane, deep-link boot & narrow Cards preference (T4)", () => {
  it("parses ?task, ?incident, ?session, ?embed=pane, auto-prefers Cards below 760px, and propagates ?embed=pane on sibling links", async () => {
    const filtersMod = (await import(pathToFileURL(join(PACKAGE_ROOT, "dist/page/filters.js")).href)) as {
      readFilterStateFromUrl: (
        search: string,
        options?: { viewportWidth?: number },
      ) => {
        view: string
        selectedTaskId: string
        selectedIncidentId: string
        selectedSessionId: string
        embedPane: boolean
        themeHint: string
      }
    }
    const cockpitUrlsMod = (await import(pathToFileURL(join(PACKAGE_ROOT, "dist/page/cockpit-urls.js")).href)) as {
      requirementReqcoonUrl: (
        cockpits: { reqcoon?: string },
        projectId: string | undefined,
        nodeId: string | undefined,
        embedded?: boolean,
      ) => string | undefined
      sessionStudioUrl: (
        cockpits: { rizzstructions?: string },
        sessionId: string | undefined,
        embedded?: boolean,
      ) => string | undefined
      propagateEmbedPane: (href: string, embedded?: boolean) => string
      propagateCockpitParams: (href: string, embedded?: boolean, theme?: "dark" | "light") => string
    }

    const narrowTable = filtersMod.readFilterStateFromUrl(
      "?view=table&task=t-b27040&embed=pane&theme=light",
      { viewportWidth: 520 },
    )
    assert.equal(narrowTable.view, "tickets")
    assert.equal(narrowTable.selectedTaskId, "t-b27040")
    assert.equal(narrowTable.embedPane, true)
    assert.equal(narrowTable.themeHint, "light")

    const wideTable = filtersMod.readFilterStateFromUrl("?view=table&incident=inc:1&session=ses-9", {
      viewportWidth: 1280,
    })
    assert.equal(wideTable.view, "table")
    assert.equal(wideTable.selectedIncidentId, "inc:1")
    assert.equal(wideTable.selectedSessionId, "ses-9")
    assert.equal(wideTable.embedPane, false)

    const narrowBoard = filtersMod.readFilterStateFromUrl("?view=board", { viewportWidth: 640 })
    assert.equal(narrowBoard.view, "tickets")

    assert.equal(
      cockpitUrlsMod.requirementReqcoonUrl({ reqcoon: "http://127.0.0.1:4173" }, "rattorney", "SRQ-RAT-014", true),
      "http://127.0.0.1:4173/?embed=pane#project=rattorney&node=SRQ-RAT-014",
    )
    assert.equal(
      cockpitUrlsMod.sessionStudioUrl({ rizzstructions: "http://127.0.0.1:4174" }, "ses-1", true),
      "http://127.0.0.1:4174/?embed=pane#session=ses-1",
    )
    assert.equal(
      cockpitUrlsMod.sessionStudioUrl({ rizzstructions: "http://127.0.0.1:4174" }, "ses-1", false),
      "http://127.0.0.1:4174/#session=ses-1",
    )
    assert.equal(
      cockpitUrlsMod.propagateCockpitParams("http://127.0.0.1:4173/#node=SRQ-1", true, "light"),
      "http://127.0.0.1:4173/?embed=pane&theme=light#node=SRQ-1",
    )
    assert.equal(
      cockpitUrlsMod.propagateCockpitParams("http://127.0.0.1:4173/", false, "dark"),
      "http://127.0.0.1:4173/?theme=dark",
    )

    // Verify served HTML carries .lc-pane-hide and .lc-pane-only Open full action
    const store = new MemoryStore()
    await store.init()
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      env: { CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json" },
    })
    try {
      const html = await (await fetch(`${server.url}?embed=pane`)).text()
      assert.match(html, /class="[^"]*lc-pane-hide[^"]*"[^>]*id="launch-dock-btn"/)
      assert.match(html, /class="sync-anchor lc-pane-hide"/)
      assert.match(html, /class="lc-button lc-button-small lc-pane-only" id="open-full-link"/)
      const jsRes = await fetch(`${server.url}embed-and-deep-link.js`)
      assert.equal(jsRes.status, 200)
    } finally {
      await server.close()
    }
  })
})
