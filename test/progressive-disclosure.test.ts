import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  RequestContractEngine,
  startRattorneyHttpServer,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

/** Server, sync, conflict, fleet, and recovery commands hidden from default solo help. */
const FULL_ONLY_COMMANDS = [
  "rattorney serve",
  "rattorney sync",
  "rattorney conflict list",
  "rattorney conflict resolve",
  "rattorney task supersede-attempt",
  "rattorney task delivery",
  "rattorney task confirm-delivery",
  "rattorney task record-merge",
  "rattorney task plan",
  "rattorney primary realign",
] as const

/** Subcommand words that must not clutter compact solo help. */
const COMPACT_OMITTED_TOKENS = [
  "rattorney serve",
  "rattorney sync",
  "rattorney conflict",
  "supersede-attempt",
  "confirm-delivery",
  "record-merge",
  "task plan",
  "task delivery",
  "primary realign",
] as const

/** Upper line bound for concise default solo help (~25 lines). */
const COMPACT_HELP_MAX_LINES = 30

interface ListedTool {
  readonly name: string
  readonly inputSchema?: {
    readonly properties?: Record<string, { readonly properties?: Record<string, unknown> }>
  }
}

function makeDeps(overrides: Partial<RattorneyMcpDeps> = {}): RattorneyMcpDeps {
  const store = overrides.store ?? new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_solo",
    warn: () => {},
    ...overrides,
  }
}

async function listTools(deps: RattorneyMcpDeps): Promise<Map<string, ListedTool>> {
  const answer = await handleRattorneyMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)
  const tools = (answer?.result as { tools: ListedTool[] }).tools
  return new Map(tools.map((tool) => [tool.name, tool]))
}

async function callMcp(deps: RattorneyMcpDeps, name: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  const res = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )
  assert.ok(res, `MCP response expected for ${name}`)
  return res
}

function toolText(res: JsonRpcResponse): string {
  assert.equal(res.error, undefined, `unexpected MCP error: ${res.error?.message}`)
  const content = (res.result as { content?: Array<{ text?: string }>; isError?: boolean })
  assert.notEqual(content.isError, true, `unexpected tool refusal: ${content.content?.[0]?.text}`)
  return content.content?.[0]?.text ?? ""
}

function buildMachineEnv(
  dir: string,
  options: {
    readonly backend?: "local" | "remote" | "couchdb"
    readonly remoteUrl?: string
    readonly configJson?: string
    readonly registryJson?: string
    readonly tools?: Record<string, Record<string, unknown>>
  } = {},
): NodeJS.ProcessEnv {
  mkdirSync(dir, { recursive: true })
  const configDir = join(dir, "config")
  mkdirSync(configDir, { recursive: true })
  if (options.configJson !== undefined) {
    writeFileSync(join(configDir, "config.json"), options.configJson, "utf8")
  }
  const registryPath = join(dir, "cmoniq-tools.json")
  if (options.registryJson !== undefined) {
    writeFileSync(registryPath, options.registryJson, "utf8")
  } else {
    writeFileSync(registryPath, JSON.stringify({ version: 1, tools: options.tools ?? {} }), "utf8")
  }
  return {
    CMONIQ_TOOLS_FILE: registryPath,
    CMONIQ_WORK_FOCUS_STATE_DIR: join(dir, "focus"),
    RATTORNEY_CONFIG_DIR: configDir,
    ...(options.backend ? { RATTORNEY_STORE_BACKEND: options.backend } : {}),
    ...(options.remoteUrl ? { RATTORNEY_REMOTE_URL: options.remoteUrl } : {}),
  }
}

function hasProperty(tool: ListedTool | undefined, property: string): boolean {
  assert.ok(tool, "expected tool in tools/list")
  return Object.hasOwn(tool.inputSchema?.properties ?? {}, property)
}

function hasHandoffProperty(tool: ListedTool | undefined, property: string): boolean {
  assert.ok(tool, "expected tool in tools/list")
  return Object.hasOwn(tool.inputSchema?.properties?.handoff?.properties ?? {}, property)
}

test("rattorney --help prints concise solo commands while --help --all prints the full command set", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  const store = new MemoryStore()

  const compact = await runCliCapture(["--help"], store)
  assert.equal(compact.code, 0, compact.err)
  assert.equal(compact.err, "")
  const compactLines = compact.out.trim().split("\n")
  assert.ok(
    compactLines.length <= COMPACT_HELP_MAX_LINES,
    `expected compact help <= ${COMPACT_HELP_MAX_LINES} lines, got ${compactLines.length}`,
  )
  assert.ok(compact.out.includes(pkg.version), "compact help includes package version")
  assert.match(compact.out, /rattorney request /)
  assert.match(compact.out, /rattorney task create/)
  assert.match(compact.out, /rattorney --help --all/)
  for (const omitted of COMPACT_OMITTED_TOKENS) {
    assert.equal(compact.out.includes(omitted), false, `compact help should omit "${omitted}"`)
  }

  for (const argv of [[], ["-h"], ["help"]]) {
    const alias = await runCliCapture(argv, store)
    assert.equal(alias.code, 0, `${argv.join(" ")}: ${alias.err}`)
    assert.equal(alias.out, compact.out, `\`rattorney ${argv.join(" ")}\` matches compact --help`)
  }

  for (const argv of [["--help", "--all"], ["-h", "--all"], ["--all", "--help"], ["--all", "-h"], ["help", "--all"]]) {
    const full = await runCliCapture(argv, store)
    assert.equal(full.code, 0, `${argv.join(" ")}: ${full.err}`)
    assert.equal(full.err, "")
    for (const command of FULL_ONLY_COMMANDS) {
      assert.ok(full.out.includes(command), `\`rattorney ${argv.join(" ")}\` should include "${command}"`)
    }
  }

  const bareAll = await runCliCapture(["--all"], store)
  assert.equal(bareAll.code, 2)
  assert.match(bareAll.err, /unknown flag: --all/)

  const helpUsage = await runCliCapture(["help", "--help"], store)
  assert.equal(helpUsage.code, 0, helpUsage.err)
  assert.match(helpUsage.out, /rattorney help \[--all\]/)

  const helpBogus = await runCliCapture(["help", "--bogus"], store)
  assert.equal(helpBogus.code, 2)
  assert.match(helpBogus.err, /unknown flag: --bogus/)
})

test("subcommand <group> --help outputs stay complete and unchanged", async () => {
  const store = new MemoryStore()

  const taskHelp = await runCliCapture(["task", "--help"], store)
  assert.equal(taskHelp.code, 0, taskHelp.err)
  for (const sub of ["plan", "delivery", "confirm-delivery", "supersede-attempt", "record-merge"]) {
    assert.ok(taskHelp.out.includes(sub), `rattorney task --help should still include ${sub}`)
  }

  for (const argv of [
    ["serve", "--help"],
    ["sync", "--help"],
    ["conflict", "--help"],
    ["primary", "--help"],
    ["primary", "realign", "--help"],
    ["task", "plan", "--help"],
  ]) {
    const res = await runCliCapture(argv, store)
    assert.equal(res.code, 0, `${argv.join(" ")}: ${res.err}`)
    assert.equal(res.err, "")
    assert.ok(res.out.includes(`rattorney ${argv.slice(0, -1).join(" ")}`))
  }
})

test("MCP tools/list omits batch without quotapus-pro/taskybara and omits host/handoff.host on local SQLite", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-solo-schema-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))

  // Solo local install: local SQLite, empty registry -> quiet schema.
  const soloEnv = buildMachineEnv(join(scratch, "solo"), { backend: "local" })
  const solo = await listTools(makeDeps({ env: soloEnv }))
  for (const name of ["create_task", "update_task"]) {
    assert.equal(hasProperty(solo.get(name), "batch"), false, `${name} omits batch`)
    assert.equal(hasProperty(solo.get(name), "handoff"), true, `${name} keeps handoff`)
    assert.equal(hasHandoffProperty(solo.get(name), "host"), false, `${name} omits handoff.host`)
    assert.equal(hasHandoffProperty(solo.get(name), "to"), true, `${name} keeps handoff.to`)
    assert.equal(hasHandoffProperty(solo.get(name), "summary"), true, `${name} keeps handoff.summary`)
    assert.equal(hasHandoffProperty(solo.get(name), "after"), true, `${name} keeps handoff.after`)
  }
  assert.equal(hasProperty(solo.get("release_task"), "handoff"), true)
  assert.equal(hasHandoffProperty(solo.get("release_task"), "host"), false)
  assert.equal(hasHandoffProperty(solo.get("release_task"), "to"), true)
  assert.equal(hasProperty(solo.get("list_tasks"), "host"), false)
  assert.equal(hasProperty(solo.get("list_tasks"), "handoffTo"), true)
  assert.equal(hasProperty(solo.get("list_ready_tasks"), "host"), false)

  // Free quotapus alone does not expose batch fields.
  const freeQuotapusEnv = buildMachineEnv(join(scratch, "free-quotapus"), {
    backend: "local",
    tools: { quotapus: { package: "@cmoniq/cmoniq-quotapus", enabled: true } },
  })
  const freeQuotapus = await listTools(makeDeps({ env: freeQuotapusEnv }))
  assert.equal(hasProperty(freeQuotapus.get("create_task"), "batch"), false)
  assert.equal(hasProperty(freeQuotapus.get("update_task"), "batch"), false)

  // Enabled quotapus-pro or taskybara (explicit true or omitted enabled) exposes batch on local store.
  for (const [label, tools] of [
    ["quotapus-pro-explicit", { "quotapus-pro": { package: "@cmoniq/cmoniq-quotapus-pro", enabled: true } }],
    ["quotapus-pro-implicit", { "quotapus-pro": { package: "@cmoniq/cmoniq-quotapus-pro" } }],
    ["taskybara-explicit", { taskybara: { package: "@cmoniq/cmoniq-taskybara", enabled: true } }],
    ["taskybara-implicit", { taskybara: { package: "@cmoniq/cmoniq-taskybara" } }],
  ] as const) {
    const env = buildMachineEnv(join(scratch, label), { backend: "local", tools })
    const listed = await listTools(makeDeps({ env }))
    for (const name of ["create_task", "update_task"]) {
      assert.equal(hasProperty(listed.get(name), "batch"), true, `${label}: ${name} exposes batch`)
      assert.equal(hasHandoffProperty(listed.get(name), "host"), false, `${label}: ${name} still omits handoff.host`)
    }
  }

  // Remote or CouchDB backend (explicit or URL-inferred) exposes host and handoff.host.
  for (const [label, opts] of [
    ["remote-explicit", { backend: "remote" }],
    ["remote-env-url", { remoteUrl: "http://127.0.0.1:8787" }],
    ["remote-config-file", { configJson: JSON.stringify({ store: { remote_url: "http://127.0.0.1:8787" } }) }],
    ["couchdb-explicit", { backend: "couchdb" }],
  ] as const) {
    const env = buildMachineEnv(join(scratch, label), opts)
    const listed = await listTools(makeDeps({ env }))
    assert.equal(hasProperty(listed.get("create_task"), "batch"), false, `${label}: batch still awaits batch tools`)
    assert.equal(hasHandoffProperty(listed.get("create_task"), "host"), true, `${label}: create_task exposes handoff.host`)
    assert.equal(hasHandoffProperty(listed.get("update_task"), "host"), true, `${label}: update_task exposes handoff.host`)
    assert.equal(hasHandoffProperty(listed.get("release_task"), "host"), true, `${label}: release_task exposes handoff.host`)
    assert.equal(hasProperty(listed.get("list_tasks"), "host"), true, `${label}: list_tasks exposes host`)
    assert.equal(hasProperty(listed.get("list_ready_tasks"), "host"), true, `${label}: list_ready_tasks exposes host`)
  }

  // Remote + batch tool enabled exposes both batch and host/handoff.host (also proves solo call did not mutate templates).
  const fullEnv = buildMachineEnv(join(scratch, "remote-and-batch"), {
    backend: "remote",
    tools: { taskybara: { package: "@cmoniq/cmoniq-taskybara", enabled: true } },
  })
  const full = await listTools(makeDeps({ env: fullEnv }))
  assert.equal(hasProperty(full.get("create_task"), "batch"), true)
  assert.equal(hasProperty(full.get("update_task"), "batch"), true)
  assert.equal(hasHandoffProperty(full.get("create_task"), "host"), true)
  assert.equal(hasProperty(full.get("list_tasks"), "host"), true)
})

test("MCP tools/list handles disabled batch tools, global disable, and malformed config/registry files safely", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-solo-schema-edge-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))

  // Tool-level enabled: false hides batch.
  const disabledToolEnv = buildMachineEnv(join(scratch, "tool-off"), {
    backend: "local",
    tools: {
      taskybara: { package: "@cmoniq/cmoniq-taskybara", enabled: false },
      "quotapus-pro": { package: "@cmoniq/cmoniq-quotapus-pro", enabled: false },
    },
  })
  const disabledTool = await listTools(makeDeps({ env: disabledToolEnv }))
  assert.equal(hasProperty(disabledTool.get("create_task"), "batch"), false)

  // Global enabled: false in cmoniq-tools.json hides batch even if tool entry is present.
  const globalOffEnv = buildMachineEnv(join(scratch, "global-off"), {
    backend: "local",
    registryJson: JSON.stringify({
      version: 1,
      enabled: false,
      tools: { taskybara: { package: "@cmoniq/cmoniq-taskybara", enabled: true } },
    }),
  })
  const globalOff = await listTools(makeDeps({ env: globalOffEnv }))
  assert.equal(hasProperty(globalOff.get("create_task"), "batch"), false)

  // Malformed registry fails safely (hides batch without throwing); malformed config fails open (keeps host).
  const corruptEnv = buildMachineEnv(join(scratch, "corrupt"), {
    configJson: "{ not valid json",
    registryJson: "{ not valid json",
  })
  const corrupt = await listTools(makeDeps({ env: corruptEnv }))
  assert.equal(hasProperty(corrupt.get("create_task"), "batch"), false)
  assert.equal(hasHandoffProperty(corrupt.get("create_task"), "host"), true)
  assert.equal(hasProperty(corrupt.get("list_tasks"), "host"), true)
})

test("rattorney serve HTTP /mcp preserves host, handoff.host, and batch even on local SQLite without local batch tools", async (t) => {
  const serviceKey = "test-http-key-01"
  const server = await startRattorneyHttpServer({
    store: new MemoryStore(),
    token: serviceKey,
    host: "127.0.0.1",
    port: 0,
  })
  t.after(() => server.close())

  const response = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
  assert.equal(response.status, 200)
  const payload = (await response.json()) as { result: { tools: ListedTool[] } }
  const tools = new Map(payload.result.tools.map((tool) => [tool.name, tool]))

  assert.equal(hasProperty(tools.get("create_task"), "batch"), true)
  assert.equal(hasProperty(tools.get("update_task"), "batch"), true)
  assert.equal(hasHandoffProperty(tools.get("create_task"), "host"), true)
  assert.equal(hasHandoffProperty(tools.get("update_task"), "host"), true)
  assert.equal(hasHandoffProperty(tools.get("release_task"), "host"), true)
  assert.equal(hasProperty(tools.get("list_tasks"), "host"), true)
  assert.equal(hasProperty(tools.get("list_ready_tasks"), "host"), true)
})

test("omitted solo MCP fields remain 100% functional when passed to tools/call", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "rat-solo-calls-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  seedBatchFocusCatalog(t)

  const soloEnv = buildMachineEnv(scratch, { backend: "local" })
  const deps = makeDeps({ env: soloEnv })

  // Confirm fields are omitted from tools/list first.
  const listed = await listTools(deps)
  assert.equal(hasProperty(listed.get("create_task"), "batch"), false)
  assert.equal(hasHandoffProperty(listed.get("create_task"), "host"), false)
  assert.equal(hasProperty(listed.get("list_tasks"), "host"), false)

  // Calling create_task with both batch and handoff.host still succeeds and persists both.
  const created = await callMcp(deps, "create_task", {
    project: "rattorney",
    title: "Hidden fields still work",
    batch: { model: "solo-model", roomEstimate: 0.1 },
    taskFocus: [{ label: "work", abilities: ["domain:general-development"] }],
    handoff: { to: "agent", summary: "continue on remote host", host: "box-2" },
  })
  const task = parseMarkedJson<{ id: string; batch?: { model: string; roomEstimate: number }; handoff?: { host?: string } }>(
    toolText(created),
  )
  assert.equal(task.batch?.model, "solo-model")
  assert.equal(task.batch?.roomEstimate, 0.1)
  assert.equal(task.handoff?.host, "box-2")

  // Filtering list_tasks and list_ready_tasks by host still works.
  const listedByHost = parseMarkedJson<Array<{ id: string }>>(
    toolText(await callMcp(deps, "list_tasks", { host: "box-2" })),
  )
  assert.deepEqual(
    listedByHost.map((entry) => entry.id),
    [task.id],
  )
  const listedOtherHost = parseMarkedJson<Array<{ id: string }>>(
    toolText(await callMcp(deps, "list_tasks", { host: "box-9" })),
  )
  assert.deepEqual(listedOtherHost, [])

  // Claim and release with handoff.host still works.
  toolText(await callMcp(deps, "claim_task", { id: task.id, session: "ses_solo" }))
  const released = parseMarkedJson<{ handoff?: { host?: string } }>(
    toolText(
      await callMcp(deps, "release_task", {
        id: task.id,
        session: "ses_solo",
        handoff: { to: "agent", summary: "moved to box-3", host: "box-3" },
      }),
    ),
  )
  assert.equal(released.handoff?.host, "box-3")
})
