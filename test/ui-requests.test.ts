import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  RECORD_SCHEMA_VERSION,
  type MessageRecord,
} from "../src/core/model.js"
import {
  REQUEST_ACCEPTED,
  REQUEST_OPEN,
  STATE_ACCEPTED,
  STATE_QUESTION,
  STATE_READING,
  STATE_VALIDATED,
  STATE_WORKING,
} from "../src/core/states.js"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { MemoryStore } from "../src/store/memory.js"
import { buildResumeSessionArgs, normalizeSessionIdeId } from "../src/ui/launch-session.js"
import { buildLiveRequestsOverview, type LiveRequestsResponse } from "../src/ui/requests-model.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { SessionTimelineResponse } from "../src/ui/session-model.js"

function makeMessage(overrides: Partial<MessageRecord> & { id: string; session: string; stamp: string }): MessageRecord {
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    received: "2026-12-26T18:00:00.000Z",
    updatedAt: "2026-12-26T18:05:00.000Z",
    state: STATE_WORKING,
    prompt: "Implement feature",
    requests: [],
    ...overrides,
  }
}

describe("rattorney UI live requests visualization API and SSE stream", () => {
  it("groups active sessions, prioritizes attention phases, and excludes concluded/chat-only messages", () => {
    const taskId = "task:2026-12-26T12-00-00-000Z-ui-polish"
    const messages: MessageRecord[] = [
      makeMessage({
        id: "msg:2026-12-26T18-00-00-000Z:ses-working",
        session: "ses-working",
        stamp: "2026-12-26T18-00-00-000Z",
        ide: "opencode",
        branch: "session/ui-polish",
        repo: "/tmp/demo-workspace",
        paths: ["08_devOps_projects/rattorney/page/main.ts", "08_devOps_projects/rattorney/page/page.css"],
        requests: [
          {
            id: "2026-12-26T18-00-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: {
              title: "Align rattorney UI to UCs",
              "requested-action": "Reorganize tabs into UC workspaces",
              "expected-result": "Tests pass and UI renders cleanly",
              taskId,
            },
          },
          {
            id: "2026-12-26T18-00-00-000Z_r2",
            state: REQUEST_ACCEPTED,
            reading: { title: "Already accepted item" },
            decision: { kind: "accepted", at: "2026-12-26T18:03:00.000Z" },
          },
        ],
      }),
      makeMessage({
        id: "msg:2026-12-26T18-02-00-000Z:ses-question",
        session: "ses-question",
        stamp: "2026-12-26T18-02-00-000Z",
        ide: "antigravity",
        state: STATE_QUESTION,
        requests: [
          {
            id: "2026-12-26T18-02-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: {
              title: "Clarify deployment target",
              ambiguity: { text: "Staging or prod?", verdict: "blocking" },
            },
            awaiting: ["Should we deploy to staging or production first?"],
          },
        ],
      }),
      makeMessage({
        id: "msg:2026-12-26T18-04-00-000Z:ses-judgement",
        session: "ses-judgement",
        stamp: "2026-12-26T18-04-00-000Z",
        state: STATE_VALIDATED,
        requests: [
          {
            id: "2026-12-26T18-04-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: { title: "Review migration plan" },
            validation: { verdict: "judgement-needed", evidence: "Plan drafted for review" },
          },
        ],
      }),
      makeMessage({
        id: "msg:2026-12-26T18-01-00-000Z:ses-chat",
        session: "ses-chat",
        stamp: "2026-12-26T18-01-00-000Z",
        state: STATE_ACCEPTED,
        message: { chat: "no task - read-only" },
        requests: [],
      }),
    ]

    const overview = buildLiveRequestsOverview(messages, Date.parse("2026-12-26T18:06:00.000Z"))
    assert.equal(overview.readOnly, true)
    assert.equal(overview.counts.sessions, 3)
    assert.equal(overview.counts.total, 3)
    assert.equal(overview.counts.needsAttention, 2)
    assert.equal(overview.counts.byPhase.question, 1)
    assert.equal(overview.counts.byPhase["judgement-needed"], 1)
    assert.equal(overview.counts.byPhase.working, 1)
    assert.equal(overview.requests[0]?.phase, "question")
    assert.equal(overview.requests[1]?.phase, "judgement-needed")
    assert.equal(overview.requests[2]?.phase, "working")
    assert.equal(overview.requests[2]?.taskShortId, deriveShortTaskId(taskId))
    assert.equal(overview.requests[2]?.pathsCount, 2)
    assert.equal(overview.sessions[0]?.needsAttentionCount, 1)
  })

  it("serves GET /api/requests, streams SSE events on GET /api/requests/stream, and refuses mutations with 405", async () => {
    const store = new MemoryStore()
    await store.init()
    await store.putMessage(
      makeMessage({
        id: "msg:2026-12-26T19-00-00-000Z:ses-live",
        session: "ses-live",
        stamp: "2026-12-26T19-00-00-000Z",
        ide: "opencode",
        branch: "session/live",
        state: STATE_READING,
        prompt: "Check live stream",
        requests: [
          {
            id: "2026-12-26T19-00-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: { title: "Live stream smoke request" },
          },
        ],
      }),
    )

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const res = await fetch(`${server.url}api/requests`)
      assert.equal(res.status, 200)
      const data = (await res.json()) as LiveRequestsResponse
      assert.equal(data.readOnly, true)
      assert.equal(data.counts.total, 1)
      assert.equal(data.requests[0]?.title, "Live stream smoke request")
      assert.equal(data.requests[0]?.phase, "working")

      const headStream = await fetch(`${server.url}api/requests/stream`, { method: "HEAD" })
      assert.equal(headStream.status, 200)
      assert.match(headStream.headers.get("content-type") ?? "", /text\/event-stream/)

      const controller = new AbortController()
      const streamRes = await fetch(`${server.url}api/requests/stream`, { signal: controller.signal })
      assert.equal(streamRes.status, 200)
      assert.match(streamRes.headers.get("content-type") ?? "", /text\/event-stream/)
      const reader = streamRes.body?.getReader()
      assert.ok(reader)
      let buffered = ""
      while (!buffered.includes("\n\n") || !buffered.includes("event: requests")) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffered += new TextDecoder().decode(chunk.value)
      }
      controller.abort()
      assert.match(buffered, /event: requests/)
      assert.match(buffered, /Live stream smoke request/)

      assert.equal((await fetch(`${server.url}api/requests`, { method: "POST" })).status, 405)
      assert.equal((await fetch(`${server.url}api/requests/stream`, { method: "DELETE" })).status, 405)
    } finally {
      await server.close()
    }
  })

  it("serves read-only GET /api/sessions/:sessionId with full chronological timeline and rejects mutations", async () => {
    const store = new MemoryStore()
    await store.init()
    const taskId = "task:2026-12-26T12-00-00-000Z-session-load"
    await store.putMessage(
      makeMessage({
        id: "msg:2026-12-26T18-00-00-000Z:ses-thread",
        session: "ses-thread",
        stamp: "2026-12-26T18-00-00-000Z",
        index: 1,
        ide: "antigravity",
        branch: "session/thread",
        repo: "/tmp/demo-workspace",
        state: STATE_ACCEPTED,
        prompt: "First turn prompt",
        paths: ["a.ts"],
        requests: [
          {
            id: "2026-12-26T18-00-00-000Z_r1",
            state: REQUEST_ACCEPTED,
            reading: { title: "First completed request", taskId },
            validation: { verdict: "completed", evidence: "Tests passed" },
            decision: { kind: "accepted", at: "2026-12-26T18-05-00.000Z", commit: "abcdef123456" },
          },
        ],
      }),
    )
    await store.putMessage(
      makeMessage({
        id: "msg:2026-12-26T18-10-00-000Z:ses-thread",
        session: "ses-thread",
        stamp: "2026-12-26T18-10-00-000Z",
        index: 2,
        ide: "antigravity",
        branch: "session/thread",
        repo: "/tmp/demo-workspace",
        state: STATE_WORKING,
        prompt: "Second turn prompt",
        paths: ["b.ts"],
        requests: [
          {
            id: "2026-12-26T18-10-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: { title: "Second active request" },
          },
        ],
      }),
    )

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const res = await fetch(`${server.url}api/sessions/ses-thread`)
      assert.equal(res.status, 200)
      const timeline = (await res.json()) as SessionTimelineResponse
      assert.equal(timeline.readOnly, true)
      assert.equal(timeline.session, "ses-thread")
      assert.equal(timeline.ide, "antigravity")
      assert.equal(timeline.branch, "session/thread")
      assert.equal(timeline.repoName, "demo-workspace")
      assert.equal(timeline.counts.messages, 2)
      assert.equal(timeline.counts.requests, 2)
      assert.equal(timeline.counts.openRequests, 1)
      assert.equal(timeline.counts.decidedRequests, 1)
      assert.equal(timeline.counts.touchedPaths, 2)
      assert.deepEqual(timeline.touchedPaths, ["a.ts", "b.ts"])
      assert.equal(timeline.messages[0]?.requests[0]?.taskShortId, deriveShortTaskId(taskId))
      assert.equal(timeline.messages[0]?.requests[0]?.phase, "accepted")
      assert.equal(timeline.messages[1]?.requests[0]?.phase, "working")

      assert.equal((await fetch(`${server.url}api/sessions/does-not-exist`)).status, 404)
      assert.equal((await fetch(`${server.url}api/sessions/%E0%A4%A`)).status, 400)
      assert.equal((await fetch(`${server.url}api/sessions/ses-thread`, { method: "POST" })).status, 405)
    } finally {
      await server.close()
    }
  })

  it("resumes a session via CSRF-protected POST /api/launch/session with argv-only flags across all IDEs", async () => {
    assert.deepEqual(buildResumeSessionArgs("opencode", "ses_1", "/tmp/w"), ["--session", "ses_1", "/tmp/w"])
    assert.deepEqual(buildResumeSessionArgs("claude-code", "ses_2", "/tmp/w"), ["--resume", "ses_2"])
    assert.deepEqual(buildResumeSessionArgs("antigravity", "ses_3", "/tmp/w"), ["--conversation", "ses_3"])
    assert.deepEqual(buildResumeSessionArgs("codex", "ses_4", "/tmp/w"), ["resume", "ses_4"])
    assert.equal(normalizeSessionIdeId("agy"), "antigravity")
    assert.equal(normalizeSessionIdeId("claude"), "claude-code")

    const store = new MemoryStore()
    await store.init()
    await store.putMessage(
      makeMessage({
        id: "msg:2026-12-26T19-00-00-000Z:ses-resume",
        session: "ses-resume",
        stamp: "2026-12-26T19-00-00-000Z",
        ide: "antigravity",
        repo: "/tmp",
        state: STATE_WORKING,
        requests: [{ id: "2026-12-26T19-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Active work" } }],
      }),
    )

    const spawned: Array<{ binary: string; args: readonly string[]; cwd: string }> = []
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      launcher: {
        resolveBinary: (cmd) => (cmd === "ghostty" || cmd === "agy" ? `/usr/bin/${cmd}` : undefined),
        spawnProcess: (spec) => {
          spawned.push({ binary: spec.binary, args: spec.args, cwd: spec.cwd })
          return { pid: 4242 }
        },
      },
    })
    try {
      assert.equal((await fetch(`${server.url}api/launch/session`)).status, 405)

      const noCsrf = await fetch(`${server.url}api/launch/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server.url.slice(0, -1) },
        body: JSON.stringify({ sessionId: "ses-resume" }),
      })
      assert.equal(noCsrf.status, 403)

      const badId = await fetch(`${server.url}api/launch/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: server.url.slice(0, -1),
          "X-CSRF-Token": server.csrfToken,
        },
        body: JSON.stringify({ sessionId: "--flag-injection" }),
      })
      assert.equal(badId.status, 400)

      const missing = await fetch(`${server.url}api/launch/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: server.url.slice(0, -1),
          "X-CSRF-Token": server.csrfToken,
        },
        body: JSON.stringify({ sessionId: "ses-unknown" }),
      })
      assert.equal(missing.status, 404)

      const okRes = await fetch(`${server.url}api/launch/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: server.url.slice(0, -1),
          "X-CSRF-Token": server.csrfToken,
        },
        body: JSON.stringify({ sessionId: "ses-resume" }),
      })
      assert.equal(okRes.status, 200)
      const okPayload = (await okRes.json()) as { ok: boolean; ide: string; sessionId: string; pid: number }
      assert.equal(okPayload.ok, true)
      assert.equal(okPayload.ide, "antigravity")
      assert.equal(okPayload.sessionId, "ses-resume")
      assert.equal(okPayload.pid, 4242)
      assert.equal(spawned.length, 1)
      assert.equal(spawned[0]?.binary, "/usr/bin/ghostty")
      assert.ok(spawned[0]?.args.includes("--conversation"))
      assert.ok(spawned[0]?.args.includes("ses-resume"))
    } finally {
      await server.close()
    }
  })

  it("renders Live Requests with one unified phase filter strip and no duplicate session/resume buttons on child cards (t-73035c)", async () => {
    interface FakeNode {
      tagName: string
      className: string
      textContent: string
      dataset: Record<string, string>
      attributes: Record<string, string>
      style: Record<string, string>
      children: FakeNode[]
      childElementCount: number
      appendChild(child: FakeNode): FakeNode
      replaceChildren(...nodes: FakeNode[]): void
      setAttribute(name: string, value: string): void
      addEventListener(): void
    }
    const makeEl = (tagName: string): FakeNode => {
      const node: FakeNode = {
        tagName: tagName.toUpperCase(),
        className: "",
        textContent: "",
        dataset: {},
        attributes: {},
        style: {},
        children: [],
        get childElementCount() {
          return this.children.filter((c) => c.tagName !== "#TEXT").length
        },
        appendChild(child: FakeNode) {
          this.children.push(child)
          return child
        },
        replaceChildren(...nodes: FakeNode[]) {
          this.children = [...nodes]
        },
        setAttribute(name: string, value: string) {
          this.attributes[name] = value
        },
        addEventListener() {},
      }
      return node
    }
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string) => Object.assign(makeEl("#TEXT"), { textContent: text }),
    }
    const flatten = (root: FakeNode): FakeNode[] => [root, ...root.children.flatMap(flatten)]
    const fullText = (node: FakeNode): string =>
      node.textContent + node.children.map(fullText).join("")

    try {
      const mod = (await import(new URL("../page/render-requests.js", import.meta.url).href)) as {
        renderLiveRequestsView: (...args: unknown[]) => void
      }
      const data = buildLiveRequestsOverview(
        [
          makeMessage({
            id: "msg:2026-12-26T18-00-00-000Z:ses-dup",
            session: "ses-dup",
            stamp: "2026-12-26T18-00-00-000Z",
            ide: "opencode",
            branch: "session/dup",
            requests: [
              { id: "2026-12-26T18-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "First live item" } },
              { id: "2026-12-26T18-00-00-000Z_r2", state: REQUEST_OPEN, reading: { title: "Second live item" } },
            ],
          }),
        ],
        Date.parse("2026-12-26T18:06:00.000Z"),
      )

      const container = makeEl("section")
      mod.renderLiveRequestsView(container, data, "all", "", "", "live", {}, false, null, {
        onFilterChange: () => {},
        onSessionChange: () => {},
        onSelectRequest: () => {},
        onLoadSession: () => {},
        onResumeSession: () => {},
        onSelectTask: () => {},
        onRetry: () => {},
      })

      const allNodes = flatten(container)
      const loadSessionBtns = allNodes.filter((n) => n.tagName === "BUTTON" && fullText(n).trim() === "Load session")
      const resumeBtns = allNodes.filter((n) => n.tagName === "BUTTON" && fullText(n).trim() === "Resume in opencode")
      assert.equal(loadSessionBtns.length, 1, "Load session should appear once in session header, not repeated per card")
      assert.equal(resumeBtns.length, 1, "Resume in <ide> should appear once in session header, not repeated per card")

      // Unified single phase filter strip (no bulky lc-kpi tiles and no second row of phase choice-pills)
      const kpis = allNodes.filter((n) => /\blc-kpi\b/.test(n.className))
      const summaryStrips = allNodes.filter((n) => /\blc-summary-strip\b/.test(n.className))
      const phaseChoicePills = allNodes.filter(
        (n) => /\blc-choice-pill\b/.test(n.className) && /All active|Needs Simon|Working|Reading/.test(fullText(n)),
      )
      assert.equal(kpis.length, 0, "Live Requests should use compact lc-summary-strip instead of lc-kpi cards")
      assert.equal(summaryStrips.length, 1, "Live Requests should render one unified lc-summary-strip phase filter")
      assert.equal(phaseChoicePills.length, 0, "Live Requests must not stack a second row of phase filter pills")
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
