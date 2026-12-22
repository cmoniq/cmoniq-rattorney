import test from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  MCP_BUILD_IDENTITY_ENV,
  MCP_INITIALIZED_ENV,
  MCP_TOOLS_HASH_ENV,
} from "../src/adapters/mcp-self-reload.js"

const DIST_INDEX_URL = pathToFileURL(resolve(import.meta.dirname, "../src/index.js")).href

interface FrameReader {
  next(timeoutMs?: number): Promise<Record<string, unknown>>
}

function createFrameReader(child: ChildProcessWithoutNullStreams): FrameReader {
  const frames: Record<string, unknown>[] = []
  const waiters: Array<(frame: Record<string, unknown>) => void> = []
  let buf = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buf += chunk
    const parts = buf.split("\n")
    buf = parts.pop() ?? ""
    for (const part of parts) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const waiter = waiters.shift()
      if (waiter) waiter(parsed)
      else frames.push(parsed)
    }
  })
  return {
    next(timeoutMs = 10_000): Promise<Record<string, unknown>> {
      const existing = frames.shift()
      if (existing) return Promise.resolve(existing)
      return new Promise((resolveFrame, rejectFrame) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onFrame)
          if (idx >= 0) waiters.splice(idx, 1)
          rejectFrame(new Error(`timed out waiting for JSON-RPC frame after ${timeoutMs}ms`))
        }, timeoutMs)
        const onFrame = (frame: Record<string, unknown>) => {
          clearTimeout(timer)
          resolveFrame(frame)
        }
        waiters.push(onFrame)
      })
    },
  }
}

function buildServerScriptSource(opts: {
  buildTag: string
  memoriesEnabled?: boolean
  watchDisk?: boolean
  swapOnFirstListTasks?: { scriptPath: string; stampPath: string; nextScript: string; nextStamp: string }
}): string {
  const memories = opts.memoriesEnabled ?? true
  const watchDisk = opts.watchDisk ?? true
  const swapHook = opts.swapOnFirstListTasks
    ? `const origListTasks = work.listTasks.bind(work)
let swapped = false
work.listTasks = async (...args) => {
  if (!swapped) {
    swapped = true
    writeFileSync(${JSON.stringify(opts.swapOnFirstListTasks.scriptPath)}, ${JSON.stringify(opts.swapOnFirstListTasks.nextScript)}, "utf8")
    writeFileSync(${JSON.stringify(opts.swapOnFirstListTasks.stampPath)}, ${JSON.stringify(opts.swapOnFirstListTasks.nextStamp)}, "utf8")
  }
  return await origListTasks(...args)
}`
    : ""
  return `import { writeFileSync } from "node:fs"
import {
  MemoryStore,
  RequestContractEngine,
  WorkEngine,
  createMcpSelfReloadController,
  runRattorneyMcpServer,
} from ${JSON.stringify(DIST_INDEX_URL)}

const store = new MemoryStore()
const work = new WorkEngine(store)
await work.createTask({
  id: "task:2026-12-21-${opts.buildTag}",
  title: "${opts.buildTag} pid=" + process.pid,
  project: "rattorney",
  verification: ["check"],
  body: "marker=${opts.buildTag}",
})
${swapHook}
const reload = createMcpSelfReloadController({ watchDisk: ${String(watchDisk)} })
await runRattorneyMcpServer(
  {
    engine: new RequestContractEngine(store),
    store,
    work,
    defaultSession: "ses_reload_test",
    features: { memories: ${String(memories)} },
    warn: (m) => process.stderr.write(m + "\\n"),
  },
  { input: process.stdin, output: process.stdout },
  reload ?? null,
)
`
}

function writeServerScript(
  dir: string,
  opts: {
    buildTag: string
    identity: string
    memoriesEnabled?: boolean
    watchDisk?: boolean
    swapOnFirstListTasks?: { nextBuildTag: string; nextIdentity: string }
  },
): string {
  const scriptPath = join(dir, "mcp-harness.mjs")
  const stampPath = join(dir, "build-identity.json")
  const swapOnFirstListTasks = opts.swapOnFirstListTasks
    ? {
        scriptPath,
        stampPath,
        nextScript: buildServerScriptSource({
          buildTag: opts.swapOnFirstListTasks.nextBuildTag,
          memoriesEnabled: opts.memoriesEnabled,
          watchDisk: opts.watchDisk,
        }),
        nextStamp: `${JSON.stringify({ identity: opts.swapOnFirstListTasks.nextIdentity, builtAt: new Date().toISOString() }, null, 2)}\n`,
      }
    : undefined
  writeFileSync(scriptPath, buildServerScriptSource({ ...opts, swapOnFirstListTasks }), "utf8")
  const stampTmp = `${stampPath}.tmp.${process.pid}`
  writeFileSync(
    stampTmp,
    `${JSON.stringify({ identity: opts.identity, builtAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  )
  renameSync(stampTmp, stampPath)
  return scriptPath
}

function toolPayloadText(frame: Record<string, unknown>): string {
  const result = frame.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ""
}

function readProcEnv(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8")
  } catch {
    return ""
  }
}

test("two tools/call lines in one chunk across a rebuild keep the same pid and drop no call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-mcp-reload-"))
  let child: ChildProcessWithoutNullStreams | undefined
  try {
    // Part A: watchDisk=true (production idle reload) — rebuild happens while idle, then two
    // tools/call lines written in ONE chunk both answer from the same pid with the new build.
    const script = writeServerScript(dir, { buildTag: "build-v1", identity: "1111111111111111", watchDisk: true })
    child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] })
    const initialPid = child.pid!
    const reader = createFrameReader(child)

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`)
    const init = await reader.next()
    assert.equal(init.id, 1)
    assert.deepEqual((init.result as { capabilities?: unknown }).capabilities, { tools: { listChanged: true } })

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n`)
    const beforeRebuild = await reader.next()
    assert.match(toolPayloadText(beforeRebuild), /build-v1/)

    // Rebuild on disk with new build identity.
    writeServerScript(dir, { buildTag: "build-v2", identity: "2222222222222222", watchDisk: true })
    // Wait briefly for the idle fs.watch execve to settle onto build-v2.
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (readProcEnv(initialPid).includes(`${MCP_BUILD_IDENTITY_ENV}=2222222222222222`)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(readProcEnv(initialPid).includes(`${MCP_BUILD_IDENTITY_ENV}=2222222222222222`), "execve updated /proc/<pid>/environ")
    assert.ok(readProcEnv(initialPid).includes(`${MCP_INITIALIZED_ENV}=1`), "execve preserved initialized flag")

    // Write TWO tools/call lines in a single chunk without sending initialize again.
    const chunk =
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n`
    child.stdin.write(chunk)

    const ans3 = await reader.next()
    const ans4 = await reader.next()
    assert.equal(ans3.id, 3)
    assert.equal(ans4.id, 4)
    assert.match(toolPayloadText(ans3), new RegExp(`build-v2 pid=${initialPid}`))
    assert.match(toolPayloadText(ans4), new RegExp(`build-v2 pid=${initialPid}`))

    child.stdin.end()
    await new Promise<void>((resolveExit) => child!.once("exit", () => resolveExit()))
  } finally {
    child?.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("buffered chunked calls are drained completely before execve swaps on the post-call path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-mcp-buffer-"))
  let child: ChildProcessWithoutNullStreams | undefined
  try {
    // Rebuild on disk deterministically INSIDE the first list_tasks call while the second call
    // from the same chunk is already buffered in pendingLines; both calls must drain on build-a
    // before execve swaps to build-b.
    const script = writeServerScript(dir, {
      buildTag: "build-a",
      identity: "aaaaaaaaaaaaaaaa",
      watchDisk: false,
      swapOnFirstListTasks: { nextBuildTag: "build-b", nextIdentity: "bbbbbbbbbbbbbbbb" },
    })
    child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] })
    const initialPid = child.pid!
    const reader = createFrameReader(child)

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`)
    await reader.next()

    const twoInOneChunk =
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n` +
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n`
    child.stdin.write(twoInOneChunk)

    // Both calls from the chunk MUST be answered (second call must not be lost to premature execve).
    const ans2 = await reader.next()
    const ans3 = await reader.next()
    assert.equal(ans2.id, 2)
    assert.equal(ans3.id, 3)
    assert.match(toolPayloadText(ans2), new RegExp(`build-a pid=${initialPid}`))
    assert.match(toolPayloadText(ans3), new RegExp(`build-a pid=${initialPid}`))

    // Now the buffer is empty, so the server execve'd into build-b on the SAME pid.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n`)
    const ans4 = await reader.next()
    assert.equal(ans4.id, 4)
    assert.match(toolPayloadText(ans4), new RegExp(`build-b pid=${initialPid}`))

    child.stdin.end()
    await new Promise<void>((resolveExit) => child!.once("exit", () => resolveExit()))
  } finally {
    child?.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("same-content rebuild (newer mtime, identical build identity) does not swap, and tool-list changes notify", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-mcp-notify-"))
  let child: ChildProcessWithoutNullStreams | undefined
  try {
    const script = writeServerScript(dir, {
      buildTag: "same-v1",
      identity: "cccccccccccccccc",
      memoriesEnabled: true,
      watchDisk: false,
    })
    child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] })
    const initialPid = child.pid!
    const reader = createFrameReader(child)

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`)
    await reader.next()

    // Touch build-identity.json and rewrite script with the SAME identity hash -> must NOT swap.
    const stampPath = join(dir, "build-identity.json")
    const future = new Date(Date.now() + 10_000)
    utimesSync(stampPath, future, future)
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n`)
    await reader.next()
    assert.equal(readProcEnv(initialPid).includes(`${MCP_TOOLS_HASH_ENV}=`), false, "same identity must not trigger execve")

    // Now change both the build identity AND the advertised tool list (memories=false).
    writeServerScript(dir, {
      buildTag: "changed-tools-v2",
      identity: "dddddddddddddddd",
      memoriesEnabled: false,
      watchDisk: false,
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`)
    const frameA = await reader.next()
    const frameB = await reader.next()
    const ping = frameA.id === 3 ? frameA : frameB
    const notif = frameA.id === 3 ? frameB : frameA
    assert.equal(ping.id, 3)
    assert.equal(notif.jsonrpc, "2.0")
    assert.equal(notif.method, "notifications/tools/list_changed")
    assert.equal(notif.id, undefined)

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_tasks", arguments: {} } })}\n`)
    const ans4 = await reader.next()
    assert.match(toolPayloadText(ans4), new RegExp(`changed-tools-v2 pid=${initialPid}`))

    child.stdin.end()
    await new Promise<void>((resolveExit) => child!.once("exit", () => resolveExit()))
  } finally {
    child?.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
