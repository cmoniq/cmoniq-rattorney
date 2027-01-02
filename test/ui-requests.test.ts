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

describe("rattorney UI live requests visualization API and SSE stream (WF-RAT-01)", () => {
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

  it("renders triage-first Live Requests with Needs you spotlight, compact active rows, folded stale sessions, and unwrapped worktree repo names (SRQ-RAT-212)", async () => {
    interface FakeNode {
      tagName: string
      className: string
      textContent: string
      open?: boolean
      title?: string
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
      const ticketMod = (await import(new URL("../page/render-request-ticket.js", import.meta.url).href)) as {
        formatCompactRequestId: (id: string) => string
      }
      const sessionMod = (await import(new URL("../page/render-session-drawer.js", import.meta.url).href)) as {
        parseXmlTaskNotification: (prompt: string) => { label: string } | undefined
      }

      const nowMs = Date.parse("2026-12-26T18:06:00.000Z")
      const data = buildLiveRequestsOverview(
        [
          makeMessage({
            id: "msg:2026-12-26T18-04-00-000Z:ses-ask",
            session: "ses-ask",
            stamp: "2026-12-26T18-04-00-000Z",
            updatedAt: "2026-12-26T18:04:00.000Z",
            ide: "antigravity",
            repo: "/tmp/demo-repo/.worktrees/45f49ea9-76f6-4dfa-82c8-2031564f23a6",
            branch: "session/ses-ask",
            state: STATE_QUESTION,
            requests: [
              {
                id: "2026-12-26T18-04-00-000Z_r1",
                state: REQUEST_OPEN,
                reading: { title: "Choose rollout direction" },
                awaiting: ["Should we deploy option A or option B?"],
              },
            ],
          }),
          makeMessage({
            id: "msg:2026-12-26T18-00-00-000Z:ses-active",
            session: "ses-active",
            stamp: "2026-12-26T18-00-00-000Z",
            updatedAt: "2026-12-26T18:00:00.000Z",
            ide: "opencode",
            repo: "/tmp/demo-repo",
            branch: "main",
            requests: [
              { id: "2026-12-26T18-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "First live item" } },
              { id: "2026-12-26T18-00-00-000Z_r2", state: REQUEST_OPEN, reading: { title: "Second live item" } },
            ],
          }),
          makeMessage({
            id: "msg:2026-12-26T04-00-00-000Z:ses-stale",
            session: "ses-stale",
            stamp: "2026-12-26T04-00-00-000Z",
            received: "2026-12-26T04:00:00.000Z",
            updatedAt: "2026-12-26T04:00:00.000Z",
            ide: "claude-code",
            repo: "/tmp/demo-repo.worktrees/old-branch",
            branch: "main",
            requests: [
              { id: "2026-12-26T04-00-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Stale 14h session" } },
            ],
          }),
        ],
        nowMs,
      )

      // Worktree paths unwrap to real repo name instead of raw UUIDs
      assert.equal(data.sessions.find((s) => s.session === "ses-ask")?.repoName, "demo-repo")
      assert.equal(data.sessions.find((s) => s.session === "ses-stale")?.repoName, "demo-repo")

      // Compact request IDs avoid leading-hyphen timestamp fragments
      assert.equal(ticketMod.formatCompactRequestId("2026-12-26T18-04-00-000Z_r1"), "#r1")
      assert.equal(ticketMod.formatCompactRequestId("2026-12-26T18-04-00-000Z_reading"), "reading")

      // XML task notifications summarize cleanly
      const parsedXml = sessionMod.parseXmlTaskNotification(
        "<task-notification><status>completed</status><summary>Background build finished</summary></task-notification>",
      )
      assert.equal(parsedXml?.label, "Background build finished (completed)")

      const container = makeEl("section")
      mod.renderLiveRequestsView(
        container,
        data,
        "all",
        "",
        "",
        "live",
        {},
        false,
        null,
        {
          onFilterChange: () => {},
          onSessionChange: () => {},
          onSelectRequest: () => {},
          onLoadSession: () => {},
          onResumeSession: () => {},
          onSelectTask: () => {},
          onRetry: () => {},
        },
        nowMs,
      )

      const allNodes = flatten(container)

      // Three triage sections: Needs you spotlight, Active sessions (<2h), Stale sessions (>=2h folded)
      const needsYouSec = allNodes.find((n) => n.dataset.liveSection === "needs-you")
      const activeSec = allNodes.find((n) => n.dataset.liveSection === "active-sessions")
      const staleFold = allNodes.find((n) => n.dataset.liveSection === "stale-sessions")
      assert.ok(needsYouSec, "expected Needs you spotlight section")
      assert.ok(flatten(needsYouSec).some((n) => /\blc-rat-speech\b/.test(n.className)), "Live Needs your action renders comic speech balloons matching Overview")
      assert.equal(allNodes.filter((n) => /\blc-zone\b/.test(n.className)).length, 0, "Live workspace uses external copper headers without nested lc-zone double borders")
      assert.ok(fullText(needsYouSec).includes("Should we deploy option A or option B?"))
      assert.ok(activeSec, "expected Active sessions rounded session card list")
      assert.ok(flatten(activeSec).some((n) => /\blc-rat-activity\b/.test(n.className) && n.dataset.kind === "session"), "active sessions render rounded lc-rat-activity session cards")
      assert.equal(flatten(activeSec).filter((n) => /\blc-card-ticket\b/.test(n.className)).length, 0, "active sessions must not nest cardstock tickets inside panels")
      assert.ok(staleFold && staleFold.tagName === "DETAILS" && staleFold.open === false && /\blc-rat-stale\b/.test(staleFold.className), "stale sessions (>=2h) must fold collapsed inside lc-rat-stale")

      // Session actions appear once per session row (not duplicated per child request)
      const timelineBtnsInActive = flatten(activeSec).filter((n) => n.tagName === "BUTTON" && fullText(n).trim() === "Timeline")
      const resumeBtnsInActive = flatten(activeSec).filter((n) => n.tagName === "BUTTON" && fullText(n).trim() === "Resume in opencode")
      assert.equal(timelineBtnsInActive.length, 1)
      assert.equal(resumeBtnsInActive.length, 1)

      // Phase strip omits permanent 0 buckets (Reading, Unvalidated, Validated)
      const phaseStrip = allNodes.find((n) => /\blc-summary-strip\b/.test(n.className))
      assert.ok(phaseStrip, "expected single phase lc-summary-strip")
      const phaseText = fullText(phaseStrip)
      assert.equal(phaseText.includes("Reading"), false, "zero-count Reading bucket should be omitted")
      assert.equal(phaseText.includes("Unvalidated"), false, "zero-count Unvalidated bucket should be omitted")
      assert.equal(phaseText.includes("Validated"), false, "zero-count Validated bucket should be omitted")

      // Filter pills group by IDE instead of duplicate `main 1` branch pills
      const idePills = allNodes.filter((n) => /\blc-choice-pill\b/.test(n.className)).map((n) => fullText(n).trim())
      assert.ok(idePills.some((p) => p.startsWith("opencode")), "expected IDE filter pill")
      assert.equal(idePills.some((p) => p.startsWith("main ")), false, "must not render duplicate main branch pills")
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })

  it("attaches read-only advisory staleSignals in GET /api/requests and renders stale chips in Live and Overview views (SRQ-RAT-218)", async () => {
    const store = new MemoryStore()
    await store.init()
    const closedTaskId = "task:2026-12-20T10-00-00-000Z-already-done"
    await store.putTask({
      schemaVersion: 1,
      type: "task",
      id: closedTaskId,
      project: "rattorney",
      title: "Already done",
      status: "resolved",
      resolution: "completed",
      closedAt: "2026-12-25T10:00:00.000Z",
      tags: [],
      blockedBy: [],
      verification: [],
      notes: [],
      commits: [],
      requestIds: [],
      body: "Done",
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    })
    await store.putMessage(
      makeMessage({
        id: "msg:2026-12-20T10-00-00-000Z:ses-stale-api",
        session: "ses-stale-api",
        stamp: "2026-12-20T10-00-00-000Z",
        ide: "opencode",
        branch: "session/ses-stale-api",
        received: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:05:00.000Z",
        state: STATE_VALIDATED,
        requests: [
          {
            id: "2026-12-20T10-00-00-000Z_r1",
            state: REQUEST_OPEN,
            reading: { title: "Stale linked-task request", taskId: closedTaskId },
            validation: { verdict: "judgement-needed", evidence: "Waiting review" },
          },
        ],
      }),
    )

    const server = await startRattorneyUiServer({ store, host: "127.0.0.1", port: 0 })
    try {
      const res = await fetch(`${server.url}api/requests`)
      assert.equal(res.status, 200)
      const data = (await res.json()) as LiveRequestsResponse
      assert.equal(data.requests.length, 1)
      assert.ok(data.requests[0]?.staleSignals?.includes("linked-task-closed"))
      assert.ok(data.requests[0]?.staleSignals?.includes("idle-over-24h"))
      assert.ok(data.sessions[0]?.staleSignals?.includes("linked-task-closed"))
      assert.ok(data.sessions[0]?.staleSignals?.includes("idle-over-24h"))
    } finally {
      await server.close()
    }

    // Verify browser renderers surface advisory stale chips on Needs you spotlight, Live rows, and Overview
    interface FakeNode {
      tagName: string
      className: string
      textContent: string
      title?: string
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
    const makeEl = (tagName: string): FakeNode => ({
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
    })
    const flatten = (root: FakeNode): FakeNode[] => [root, ...root.children.flatMap(flatten)]
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => makeEl(tag),
      createTextNode: (text: string) => Object.assign(makeEl("#TEXT"), { textContent: text }),
    }
    try {
      const spotlightMod = (await import(new URL("../page/render-live-spotlight.js", import.meta.url).href)) as {
        renderLiveAttentionCard: (...args: unknown[]) => FakeNode
      }
      const sessionsMod = (await import(new URL("../page/render-live-sessions.js", import.meta.url).href)) as {
        renderSessionRowList: (...args: unknown[]) => FakeNode
      }
      const overviewNeedsMod = (await import(new URL("../page/render-overview-needs.js", import.meta.url).href)) as {
        renderOverviewNeedsSection: (...args: unknown[]) => FakeNode
      }
      const drawerMod = (await import(new URL("../page/render-record-drawer.js", import.meta.url).href)) as {
        renderLiveRequestDrawer: (...args: unknown[]) => void
      }
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z")
      const reqItem = {
        id: "r-stale-ui",
        messageId: "msg:stale",
        session: "ses-stale-ui",
        ide: "opencode",
        repoName: "demo",
        title: "Review closed task",
        phase: "judgement-needed",
        needsAttention: true,
        receivedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: "2026-12-28T10:05:00.000Z",
        awaitingQuestions: [],
        requirements: [],
        tags: [],
        pathsCount: 0,
        paths: [],
        staleSignals: ["linked-task-closed", "idle-over-24h"],
        noReplyDefault: {
          kind: "accepted" as const,
          reason: "No reply means keep defaults",
          onSessionEnd: true,
          afterHours: 24,
          armedAt: "2026-12-28T10:05:00.000Z",
        },
      }
      const sessionGroup = {
        session: "ses-stale-ui",
        ide: "opencode",
        repoName: "demo",
        latestUpdatedAt: "2026-12-28T10:05:00.000Z",
        needsAttentionCount: 1,
        highestPhase: "judgement-needed",
        staleSignals: ["linked-task-closed", "idle-over-24h"],
        requests: [reqItem],
      }

      const card = spotlightMod.renderLiveAttentionCard(reqItem, nowMs, {}, {
        onSelectRequest: () => {},
        onLoadSession: () => {},
        onResumeSession: () => {},
        onSelectTask: () => {},
      })
      const cardChips = flatten(card).filter((n) => Boolean(n.dataset.staleSignal))
      assert.deepEqual(
        cardChips.map((n) => n.dataset.staleSignal),
        ["linked-task-closed", "idle-over-24h"],
      )
      assert.equal(flatten(card).find((n) => Boolean(n.dataset.noReplyDefault))?.dataset.noReplyDefault, "accepted")

      const list = sessionsMod.renderSessionRowList([sessionGroup], nowMs, new Map(), {
        onSelectRequest: () => {},
        onLoadSession: () => {},
        onResumeSession: () => {},
        onSelectTask: () => {},
      })
      const rowChips = flatten(list).filter((n) => Boolean(n.dataset.staleSignal))
      assert.deepEqual(
        rowChips.map((n) => n.dataset.staleSignal),
        ["linked-task-closed", "idle-over-24h"],
      )
      assert.equal(flatten(list).find((n) => Boolean(n.dataset.noReplyDefault))?.dataset.noReplyDefault, "accepted")

      const overviewPanel = overviewNeedsMod.renderOverviewNeedsSection({
        tasks: [],
        liveRequests: [reqItem],
        incidents: [],
        parkedConflictsCount: 0,
        conflicts: [],
        localHost: "devbox",
        nowMs,
        callbacks: {
          onSelectTask: () => {},
          onLaunchTask: () => {},
          onHandBackTask: () => {},
          onSelectLiveRequest: () => {},
          onResumeSession: () => {},
          onSelectIncident: () => {},
          onOpenLiveAttention: () => {},
          onOpenTasksFilter: () => {},
          onOpenBackend: () => {},
        },
      })
      const overviewChips = flatten(overviewPanel).filter((n) => Boolean(n.dataset.staleSignal))
      assert.deepEqual(
        overviewChips.map((n) => n.dataset.staleSignal),
        ["linked-task-closed", "idle-over-24h"],
      )
      assert.equal(flatten(overviewPanel).find((n) => Boolean(n.dataset.noReplyDefault))?.dataset.noReplyDefault, "accepted")

      const drawerBadges = makeEl("div")
      const drawerTitle = makeEl("h2")
      const drawerBody = makeEl("div")
      drawerMod.renderLiveRequestDrawer(drawerBadges, drawerTitle, drawerBody, reqItem, {}, () => {})
      assert.equal(flatten(drawerBody).find((n) => Boolean(n.dataset.noReplyDefault))?.dataset.noReplyDefault, "accepted")
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
