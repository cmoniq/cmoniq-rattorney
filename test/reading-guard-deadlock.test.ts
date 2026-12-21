import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { targetsPrimaryCheckout } from "../src/core/checkout-guard.js"
import { partsWithDirectory } from "../src/core/command-scope.js"
import { splitRequestChain } from "../src/core/request-chain.js"
import { commandChangesSomething, isRattorneySelfCommand } from "../src/core/write-detect-commands.js"
import { decideWriteGate } from "../src/core/write-gate.js"
import { createReadBudgetTool } from "../src/adapters/read-budget-tool.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"

describe("reading/checkout guard deadlock regressions", () => {
  it("keeps 2>&1 intact in partsWithDirectory and exempts piped rattorney request reading from primary-checkout guard", () => {
    const cmd = 'rattorney request reading --session s1 --chat "no task - read-only" 2>&1 | tail -5'
    const parts = partsWithDirectory(cmd, "/repo")
    assert.equal(parts.length, 2)
    assert.match(parts[0].text, /2>&1$/)
    assert.equal(parts[1].text, "tail -5")

    const hits = targetsPrimaryCheckout({
      tool: "Bash",
      input: { command: cmd },
      cwd: "/repo",
      primaryRoot: "/repo",
      linkDirs: [],
      rawWrittenPaths: [],
    })
    assert.equal(hits, false)

    const gate = decideWriteGate({
      record: {
        id: "msg:1:s1",
        stamp: "2026-12-20T00-00-00-000Z",
        session: "s1",
        prompt: "check incident",
        requests: [],
      } as any,
      earlierRecords: [],
      tool: "Bash",
      input: { command: cmd },
      toolStyle: "tools",
    })
    assert.equal(gate.allowed, true)
  })

  it("allows leading env assignments before rattorney request reading", () => {
    const plain = 'RATTORNEY_GUARD_CHECKOUT=off rattorney request reading --session s1 --chat "no task - read-only"'
    assert.equal(isRattorneySelfCommand(plain), true)
    assert.equal(commandChangesSomething(plain), false)

    const piped = `${plain} 2>&1 | tail -5`
    const chain = splitRequestChain(piped)
    assert.ok(chain)
    assert.equal(chain.words[0], "rattorney")
    assert.equal(chain.words[1], "request")
    assert.equal(chain.words[2], "reading")
  })

  it("treats --help on rattorney subcommands as read-only", () => {
    assert.equal(commandChangesSomething("rattorney incident open --help 2>&1 | head -40"), false)
    assert.equal(commandChangesSomething("rattorney worktree --help"), false)
    assert.equal(commandChangesSomething("rattorney worktree create --help"), false)
    assert.equal(commandChangesSomething("rattorney incident open --title x"), true)
  })

  it("exempts ToolSearch from the read budget after the read limit is exhausted", async () => {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store, new WorkEngine(store))
    await engine.recordPrompt({ session: "s-budget", prompt: "investigate" })
    const tool = createReadBudgetTool({ engine, limit: 1 })

    const firstRead = await tool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "s-budget",
      tool: "Read",
      path: "/tmp/a.txt",
    })
    assert.deepEqual(firstRead, [])

    const secondRead = await tool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "s-budget",
      tool: "Read",
      path: "/tmp/b.txt",
    })
    assert.equal(secondRead[0]?.kind, "refuse")

    const toolSearch = await tool.handle({
      kind: "tool.before",
      ide: "claude-code",
      sessionId: "s-budget",
      tool: "ToolSearch",
      input: { query: "read_request rattorney" },
    })
    assert.deepEqual(toolSearch, [])
  })
})
