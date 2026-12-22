import assert from "node:assert/strict"
import test from "node:test"
import { runCli } from "../src/cli/main.js"
import { handleRattorneyMcpRequest } from "../src/adapters/mcp-server.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { WorkEngine } from "../src/core/work-engine.js"
import type { AbilityCatalogData } from "../src/core/task-focus.js"

/** Proves SRQ-RAT-014 quiet default task listings (`audit-plans` omitted unless `--chain` or `--all`) and CLI `task update --title --body`. */

const TEST_CATALOG: AbilityCatalogData = {
  abilities: ["skill:req-authoring-and-audit"],
  focusProfiles: { "audit-srq": ["skill:req-authoring-and-audit"] },
}

async function seedTasks(store: MemoryStore): Promise<{ humanId: string; auditId: string }> {
  const engine = new WorkEngine(store, undefined, { readCatalog: () => TEST_CATALOG })
  const human = await engine.createTask({
    project: "alpha",
    title: "Implement feature A",
    body: "Human task body",
  })
  assert.ok(human.ok && human.value)
  const audit = await engine.createTask({
    project: "alpha",
    title: "audit SRQ-ALP-001 · 1200 tokens · aabbccdd",
    chain: "audit-plans",
    body: "Original audit plan body",
    taskFocus: [{ label: "Audit", profile: "audit-srq" }],
  })
  assert.ok(audit.ok && audit.value, audit.ok ? "" : audit.detail)
  return { humanId: human.value.id, auditId: audit.value.id }
}

async function captureCli(argv: string[], store: MemoryStore): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    const code = await runCli(argv, store)
    return { code, stdout, stderr }
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
}

test("SRQ-RAT-014: CLI task list omits audit-plans by default and includes them with --chain or --all", async () => {
  const store = new MemoryStore()
  const { humanId, auditId } = await seedTasks(store)

  const def = await captureCli(["task", "list", "--project", "alpha"], store)
  assert.equal(def.code, 0)
  const defItems = JSON.parse(def.stdout) as Array<{ id: string }>
  assert.deepEqual(defItems.map((t) => t.id), [humanId])

  const all = await captureCli(["task", "list", "--project", "alpha", "--all"], store)
  assert.equal(all.code, 0)
  const allItems = JSON.parse(all.stdout) as Array<{ id: string }>
  assert.deepEqual(allItems.map((t) => t.id).sort(), [humanId, auditId].sort())

  const chained = await captureCli(["task", "list", "--project", "alpha", "--chain", "audit-plans"], store)
  assert.equal(chained.code, 0)
  const chainItems = JSON.parse(chained.stdout) as Array<{ id: string }>
  assert.deepEqual(chainItems.map((t) => t.id), [auditId])

  const ready = await captureCli(["task", "ready", "--project", "alpha"], store)
  assert.equal(ready.code, 0)
  const readyItems = JSON.parse(ready.stdout) as Array<{ id: string }>
  assert.deepEqual(readyItems.map((t) => t.id).sort(), [humanId, auditId].sort())
})

test("SRQ-RAT-014: MCP list_tasks omits audit-plans by default and includes them with chain or includeAll", async () => {
  const store = new MemoryStore()
  const { humanId, auditId } = await seedTasks(store)
  const deps = {
    engine: new RequestContractEngine(store),
    store,
    defaultSession: "test-session",
    repoRoot: process.cwd(),
  }

  const call = async (name: string, args: Record<string, unknown>) => {
    const resp = await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      deps,
    )
    const content = (resp?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "[]"
    return JSON.parse(content) as Array<{ id: string }>
  }

  assert.deepEqual((await call("list_tasks", { project: "alpha" })).map((t) => t.id), [humanId])
  assert.deepEqual((await call("list_tasks", { project: "alpha", includeAll: true })).map((t) => t.id).sort(), [humanId, auditId].sort())
  assert.deepEqual((await call("list_tasks", { project: "alpha", chain: "audit-plans" })).map((t) => t.id), [auditId])
  assert.deepEqual((await call("list_ready_tasks", { project: "alpha" })).map((t) => t.id).sort(), [humanId, auditId].sort())
})

test("CLI task update refreshes title and body in place while preserving task history", async () => {
  const store = new MemoryStore()
  const { auditId } = await seedTasks(store)

  const res = await captureCli(
    [
      "task",
      "update",
      auditId,
      "--title",
      "audit SRQ-ALP-001 · 1500 tokens · 11223344",
      "--body",
      "Updated audit plan body",
    ],
    store,
  )
  assert.equal(res.code, 0, res.stderr)
  const updated = await store.getTask(auditId)
  assert.equal(updated?.value.title, "audit SRQ-ALP-001 · 1500 tokens · 11223344")
  assert.equal(updated?.value.body, "Updated audit plan body")
  assert.equal(updated?.value.versions?.length, 1)
})
