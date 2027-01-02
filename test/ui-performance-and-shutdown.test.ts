import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { RECORD_SCHEMA_VERSION, type MessageRecord } from "../src/core/model.js"
import { REQUEST_OPEN, STATE_VALIDATED, STATE_WORKING } from "../src/core/states.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import type { Task } from "../src/core/work-model.js"
import { MemoryStore } from "../src/store/memory.js"
import type { MessageFilter, Store } from "../src/store/types.js"
import { createAsyncWorktreeInspector } from "../src/ui/live-session-worktree.js"
import { startRattorneyUiServer } from "../src/ui/server.js"

function makeMessage(overrides: Partial<MessageRecord> & { id: string; session: string; stamp: string }): MessageRecord {
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    received: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:05:00.000Z",
    state: STATE_WORKING,
    prompt: "Run task",
    requests: [],
    ...overrides,
  }
}

function makeTask(overrides: Partial<Task> & { id: string; title: string }): Task {
  return {
    schemaVersion: 1,
    type: "task",
    project: "rattorney",
    status: "open",
    tags: [],
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "Task details",
    createdAt: "2026-12-30T08:00:00.000Z",
    updatedAt: "2026-12-30T08:00:00.000Z",
    ...overrides,
  }
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder()
  let buf = ""
  const deadline = Date.now() + timeoutMs
  while (!predicate(buf)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`Timed out waiting for SSE match; buffer=${buf.slice(-300)}`)
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((_, reject) =>
        setTimeout(() => reject(new Error(`SSE read timeout; buffer=${buf.slice(-300)}`)), remaining),
      ),
    ])
    if (chunk.done) break
    buf += decoder.decode(chunk.value, { stream: true })
  }
  return buf
}

describe("rattorney-ui hot-path performance and fast SIGTERM shutdown regressions", () => {
  it("reads open messages only once per GET /api/requests snapshot and refreshes if an idle request expires", async () => {
    const base = new MemoryStore()
    await base.init()
    const nowMs = Date.parse("2026-12-30T12:00:00.000Z")
    await base.putMessage(
      makeMessage({
        id: "msg:2026-12-30T10-00-00-000Z:ses-once",
        session: "ses-once",
        stamp: "2026-12-30T10-00-00-000Z",
        requests: [{ id: "2026-12-30T10-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Single read" } }],
      }),
    )

    let openOnlyCalls = 0
    const countingStore: Store = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "listAllMessages") {
          return async (filter?: MessageFilter) => {
            if (filter?.openOnly) openOnlyCalls += 1
            return await target.listAllMessages(filter)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    })

    const server = await startRattorneyUiServer({
      store: countingStore,
      host: "127.0.0.1",
      port: 0,
      now: () => nowMs,
      liveSessionDeps: { findBinary: () => undefined },
    })
    try {
      const res = await fetch(`${server.url}api/requests`)
      assert.equal(res.status, 200)
      assert.equal(openOnlyCalls, 1, `expected 1 listAllMessages({ openOnly: true }) call, got ${openOnlyCalls}`)

      await base.putMessage(
        makeMessage({
          id: "msg:2026-12-30T08-00-00-000Z:ses-expiring",
          session: "ses-expiring",
          stamp: "2026-12-30T08-00-00-000Z",
          received: "2026-12-30T08:00:00.000Z",
          updatedAt: "2026-12-30T08:00:00.000Z",
          state: STATE_VALIDATED,
          requests: [
            {
              id: "2026-12-30T08-00-00-000Z_r1",
              state: REQUEST_OPEN,
              reading: { title: "Auto-expire me" },
              validation: { verdict: "judgement-needed", evidence: "Ready" },
              noReplyDefault: {
                kind: "accepted",
                reason: "Idle timeout",
                onSessionEnd: true,
                afterHours: 2,
                armedAt: "2026-12-30T08:00:00.000Z",
              },
            },
          ],
        }),
      )
      const res2 = await fetch(`${server.url}api/requests`)
      assert.equal(res2.status, 200)
      const body2 = (await res2.json()) as { requests: Array<{ id: string }> }
      assert.deepEqual(
        body2.requests.map((r) => r.id),
        ["2026-12-30T10-00-00-000Z_r1"],
      )
    } finally {
      await server.close()
    }
  })

  it("scopes triage task classification in GET /api/requests to linked open-request tasks while preserving predecessor classification", async () => {
    const base = new MemoryStore()
    await base.init()
    const pred = makeTask({ id: "task:2026-12-30T08-00-00-000Z-pred", title: "Open predecessor", status: "open" })
    const linked = makeTask({
      id: "task:2026-12-30T08-01-00-000Z-linked",
      title: "Linked task waiting on pred",
      status: "open",
      blockedBy: [pred.id],
    })
    await base.putTask(pred)
    await base.putTask(linked)
    for (let i = 0; i < 50; i += 1) {
      await base.putTask(
        makeTask({
          id: `task:2026-12-30T08-02-${String(i).padStart(2, "0")}-000Z-unrelated-${i}`,
          title: `Unrelated task ${i}`,
          status: "open",
        }),
      )
    }
    await base.putMessage(
      makeMessage({
        id: "msg:2026-12-30T10-00-00-000Z:ses-scoped",
        session: "ses-scoped",
        stamp: "2026-12-30T10-00-00-000Z",
        requests: [
          {
            id: "2026-12-30T10-00-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: { title: "Work on linked task via short ID", taskId: deriveShortTaskId(linked.id) },
          },
        ],
      }),
    )

    let unrelatedBlockedByReads = 0
    const instrumentedStore: Store = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "listTasks") {
          return async (filter?: Parameters<Store["listTasks"]>[0]) => {
            const docs = await target.listTasks(filter)
            return docs.map((doc) => {
              if (!doc.value.id.includes("unrelated-")) return doc
              const rawBlockedBy = doc.value.blockedBy
              const wrapped = new Proxy(doc.value, {
                get(taskTarget, taskProp, taskReceiver) {
                  if (taskProp === "blockedBy") {
                    unrelatedBlockedByReads += 1
                    return rawBlockedBy
                  }
                  return Reflect.get(taskTarget, taskProp, taskReceiver)
                },
              })
              return { ...doc, value: wrapped }
            })
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    })

    const server = await startRattorneyUiServer({
      store: instrumentedStore,
      host: "127.0.0.1",
      port: 0,
      liveSessionDeps: { findBinary: () => undefined },
    })
    try {
      const res = await fetch(`${server.url}api/requests`)
      assert.equal(res.status, 200)
      const body = (await res.json()) as {
        requests: Array<{ triage?: { linkedTask?: { id: string; effectiveStatus: string } } }>
      }
      assert.equal(body.requests[0]?.triage?.linkedTask?.id, linked.id)
      assert.equal(body.requests[0]?.triage?.linkedTask?.effectiveStatus, "waiting")
      assert.equal(
        unrelatedBlockedByReads,
        0,
        `expected unrelated tasks not to be classified during triage, got ${unrelatedBlockedByReads} blockedBy reads`,
      )
    } finally {
      await server.close()
    }
  })

  it("shares a single SSE poller across multiple /api/requests/stream clients and stops polling when all disconnect", async () => {
    const base = new MemoryStore()
    await base.init()
    await base.putMessage(
      makeMessage({
        id: "msg:2026-12-30T10-00-00-000Z:ses-sse-1",
        session: "ses-sse-1",
        stamp: "2026-12-30T10-00-00-000Z",
        requests: [{ id: "2026-12-30T10-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Initial SSE item" } }],
      }),
    )

    let openOnlyCalls = 0
    const countingStore: Store = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "listAllMessages") {
          return async (filter?: MessageFilter) => {
            if (filter?.openOnly) openOnlyCalls += 1
            return await target.listAllMessages(filter)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    })

    const server = await startRattorneyUiServer({
      store: countingStore,
      host: "127.0.0.1",
      port: 0,
      requestStreamPollMs: 40,
      liveSessionDeps: { findBinary: () => undefined },
    })

    const controllers = [new AbortController(), new AbortController(), new AbortController()]
    try {
      const streams = await Promise.all(
        controllers.map(async (ctrl) => {
          const res = await fetch(`${server.url}api/requests/stream`, { signal: ctrl.signal })
          assert.equal(res.status, 200)
          const reader = res.body!.getReader()
          const initial = await readSseUntil(reader, (txt) => txt.includes("Initial SSE item"))
          assert.match(initial, /event: requests/)
          return reader
        }),
      )

      const callsBeforeUpdate = openOnlyCalls
      await base.putMessage(
        makeMessage({
          id: "msg:2026-12-30T10-05-00-000Z:ses-sse-2",
          session: "ses-sse-2",
          stamp: "2026-12-30T10-05-00-000Z",
          requests: [{ id: "2026-12-30T10-05-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Broadcast fanout item" } }],
        }),
      )

      await Promise.all(streams.map((reader) => readSseUntil(reader, (txt) => txt.includes("Broadcast fanout item"))))
      const callsDuringFanout = openOnlyCalls - callsBeforeUpdate
      assert.ok(callsDuringFanout <= 3, `expected shared poller fan-out to do <= 3 reads across 3 clients, got ${callsDuringFanout}`)

      for (const ctrl of controllers) ctrl.abort()
      await new Promise((resolve) => setTimeout(resolve, 80))
      const callsAfterDisconnect = openOnlyCalls
      await new Promise((resolve) => setTimeout(resolve, 140))
      assert.equal(openOnlyCalls, callsAfterDisconnect, "SSE poller must stop once all clients disconnect")
    } finally {
      for (const ctrl of controllers) ctrl.abort()
      await server.close()
    }
  })

  it("inspects worktrees asynchronously with TTL caching across clean, dirty, and missing session worktrees", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-async-wt-"))
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
      execFileSync("git", ["config", "user.email", "test@localhost"], { cwd: dir, stdio: "ignore" })
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" })
      execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: dir, stdio: "ignore" })
      writeFileSync(join(dir, "README.md"), "hello\n", "utf8")
      execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" })
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" })

      let clockMs = Date.parse("2026-12-30T12:00:00.000Z")
      let gitInvocations = 0
      const inspector = createAsyncWorktreeInspector({
        now: () => clockMs,
        ttlMs: 5_000,
        execGit: async (cwd, args) => {
          gitInvocations += 1
          try {
            return execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
          } catch {
            return undefined
          }
        },
      })

      const rec = makeMessage({ id: "msg:wt1", session: "ses-wt1", stamp: "2026-12-30T10-00-00-000Z", repo: dir })
      const clean = await inspector(rec, clockMs)
      assert.equal(clean.state, "present-clean")
      assert.equal(clean.commitsAhead, 0)
      const callsAfterFirst = gitInvocations
      assert.ok(callsAfterFirst > 0)

      writeFileSync(join(dir, "dirty.txt"), "uncommitted\n", "utf8")
      clockMs += 1_000
      const cached = await inspector(rec, clockMs)
      assert.equal(cached.state, "present-clean")
      assert.equal(gitInvocations, callsAfterFirst, "cached worktree probe must not re-run git within TTL")

      clockMs += 5_000
      const dirty = await inspector(rec, clockMs)
      assert.equal(dirty.state, "present-dirty")
      assert.ok(gitInvocations > callsAfterFirst)

      const missing = await inspector(
        makeMessage({
          id: "msg:wt-missing",
          session: "ses-missing",
          stamp: "2026-12-30T10-00-00-000Z",
          repo: join(dir, ".worktrees", "gone-session"),
          branch: "session/gone-session",
        }),
        clockMs,
      )
      assert.equal(missing.state, "missing")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("closes promptly on shutdown even while an active HTTP request is still in flight", async () => {
    const base = new MemoryStore()
    await base.init()

    let enteredMemories!: () => void
    const memoriesStarted = new Promise<void>((resolve) => {
      enteredMemories = resolve
    })
    let releaseMemories!: () => void
    const memoriesGate = new Promise<void>((resolve) => {
      releaseMemories = resolve
    })

    const slowStore: Store = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "listMemories") {
          return async () => {
            enteredMemories()
            await memoriesGate
            return await target.listMemories()
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    })

    const server = await startRattorneyUiServer({
      store: slowStore,
      host: "127.0.0.1",
      port: 0,
      closeGraceMs: 80,
      liveSessionDeps: { findBinary: () => undefined },
    })

    const pendingFetch = fetch(`${server.url}api/memories`).catch(() => undefined)
    try {
      await memoriesStarted
      const t0 = performance.now()
      const outcome = await Promise.race([
        server.close().then(() => "closed" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_500)),
      ])
      const elapsedMs = Math.round(performance.now() - t0)
      assert.equal(outcome, "closed", `expected server.close() to complete promptly instead of hanging (${elapsedMs}ms)`)
      assert.ok(elapsedMs < 1_000, `expected close() in <1000ms, got ${elapsedMs}ms`)
    } finally {
      releaseMemories()
      await pendingFetch
      await server.close()
    }
  })
})
