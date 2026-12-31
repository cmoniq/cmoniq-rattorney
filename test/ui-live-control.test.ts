import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type { LocalLiveExecResult, LocalLiveSessionsDeps, LocalLiveSpawnInput, ProcessInfo } from "@cmoniq/cmoniq-ide-adapter"
import { MemoryStore } from "../src/store/memory.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import { renderLiveRequestRespondCard } from "../page/render-live-request-actions.js"
import { renderLiveAttentionCard } from "../page/render-live-spotlight.js"
import { renderSessionRowList } from "../page/render-live-sessions.js"
import type { LiveRequestItem, LiveSessionGroup } from "../page/render-request-ticket.js"

const NOW_MS = Date.parse("2026-12-30T12:00:00.000Z")

class FakeEl {
  tagName: string
  className = ""
  textContent = ""
  title = ""
  id = ""
  type = ""
  placeholder = ""
  value = ""
  rows = 0
  maxLength = 0
  hidden = false
  disabled = false
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeEl[] = []
  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get childElementCount(): number {
    return this.children.length
  }
  appendChild(child: FakeEl): FakeEl {
    this.children.push(child)
    return child
  }
  replaceChildren(...nodes: FakeEl[]): void {
    this.children = [...nodes]
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v)
  }
  addEventListener(): void {}
  focus(): void {}
}

function flatten(node: FakeEl): FakeEl[] {
  const out: FakeEl[] = [node]
  for (const child of node.children) out.push(...flatten(child))
  return out
}

function fullText(node: FakeEl): string {
  return flatten(node)
    .map((n) => n.textContent)
    .filter(Boolean)
    .join(" ")
}

function makeFakeDoc() {
  return {
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const n = new FakeEl("#text")
      n.textContent = text
      return n
    },
  }
}

const WMCTRL_OUT = [
  "0x02400004  0 781346 host-a ✳ Claude Interactive",
  "0x03600004  0 4158580 host-a Antigravity Session",
].join("\n")

const CLAUDE_AGENTS_OUT = JSON.stringify([
  {
    pid: 3895371,
    cwd: "/tmp",
    kind: "interactive",
    sessionId: "ses-claude-fg",
    name: "Claude FG",
    status: "busy",
  },
  {
    pid: 2522137,
    id: "bg42",
    cwd: "/tmp",
    kind: "background",
    sessionId: "ses-claude-bg",
    name: "Claude BG",
    status: "idle",
  },
])

const OPENCODE_SESSIONS_OUT = JSON.stringify([
  { id: "ses-opencode-live", title: "Live OC", directory: "/tmp" },
])

function makeProcReader(): (pid: number) => ProcessInfo | null {
  const map = new Map<number, ProcessInfo>([
    [3895371, { pid: 3895371, ppid: 781346, comm: "claude" }],
    [781346, { pid: 781346, ppid: 1, comm: "ghostty" }],
    [4158707, { pid: 4158707, ppid: 4158580, comm: "language_server" }],
    [4158580, { pid: 4158580, ppid: 1, comm: "antigravity-app" }],
  ])
  return (pid) => map.get(pid) ?? null
}

async function seedSessions(store: MemoryStore): Promise<void> {
  const records = [
    {
      id: "msg:1",
      session: "ses-claude-fg",
      ide: "claude-code",
      repo: "/tmp",
      prompt: "Run checks",
      state: "question" as const,
      title: "Clarify option",
    },
    {
      id: "msg:2",
      session: "ses-claude-bg",
      ide: "claude-code",
      repo: "/tmp",
      prompt: "Audit background",
      state: "working" as const,
      title: "Background audit",
    },
    {
      id: "msg:3",
      session: "ses-opencode-live",
      ide: "opencode",
      repo: "/tmp",
      prompt: "Implement feature",
      state: "question" as const,
      title: "Pick layout",
    },
    {
      id: "msg:4",
      session: "ses-codex-live",
      ide: "codex",
      repo: "/tmp",
      prompt: "Patch parser",
      state: "working" as const,
      title: "Parser tweak",
    },
    {
      id: "msg:5",
      session: "ses-agy-live",
      ide: "antigravity",
      repo: "/tmp",
      prompt: "Update UI",
      state: "question" as const,
      title: "Antigravity Session",
      fields: { idePid: 4158707 },
    },
    {
      id: "msg:6",
      session: "ses-claude-stopped",
      ide: "claude-code",
      repo: "/tmp",
      prompt: "Earlier work",
      state: "question" as const,
      title: "Stopped Claude",
    },
  ]
  for (const r of records) {
    await store.putMessage({
      id: r.id,
      schemaVersion: 2,
      type: "message",
      session: r.session,
      stamp: "2026-12-30T11-50-00-000Z",
      received: "2026-12-30T11:50:00.000Z",
      updatedAt: "2026-12-30T11:55:00.000Z",
      prompt: r.prompt,
      ide: r.ide,
      repo: r.repo,
      ...(r.fields ? { fields: r.fields } : {}),
      state: r.state,
      requests: [
        {
          id: `${r.id}_r1`,
          state: "open",
          reading: { title: r.title, "requested-action": r.title, "expected-result": "Done" },
          ...(r.state === "question" ? { questions: [{ question: "Which option?", askedAt: "2026-12-30T11:51:00.000Z" }] } : {}),
        },
      ],
      paths: [],
    })
  }
}

describe("rattorney UI local live session control via ide-adapter (SRQ-RAT-216, WF-RAT-01)", () => {
  it("exposes GET /api/live/local with TTL cache, 405 on mutations, and localControl enrichment on /api/requests and /api/sessions/:id", async () => {
    const store = new MemoryStore()
    await store.init()
    await seedSessions(store)

    let probeCount = 0
    let clockMs = NOW_MS
    const liveDeps: LocalLiveSessionsDeps = {
      platform: "linux",
      env: { DISPLAY: ":0", PATH: "/usr/bin" },
      readProcess: makeProcReader(),
      findBinary: (cmd) => `/usr/bin/${cmd}`,
      execCommand: async (binary, args): Promise<LocalLiveExecResult> => {
        if (binary.endsWith("/wmctrl") && args[0] === "-lp") {
          probeCount += 1
          return { ok: true, exitCode: 0, stdout: WMCTRL_OUT, stderr: "" }
        }
        if (binary.endsWith("/claude")) return { ok: true, exitCode: 0, stdout: CLAUDE_AGENTS_OUT, stderr: "" }
        if (binary.endsWith("/opencode")) return { ok: true, exitCode: 0, stdout: OPENCODE_SESSIONS_OUT, stderr: "" }
        return { ok: false, exitCode: 1, stdout: "", stderr: "" }
      },
    }

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => clockMs,
      liveSessionDeps: liveDeps,
    })
    try {
      // 405 on mutating /api/live/local
      const badMethod = await fetch(`${server.url}api/live/local`, { method: "POST" })
      assert.equal(badMethod.status, 405)
      assert.equal(badMethod.headers.get("allow"), "GET, HEAD")

      // GET /api/live/local caches within 3s TTL and omits raw X11 windowId from JSON
      const res1 = await fetch(`${server.url}api/live/local`)
      assert.equal(res1.status, 200)
      const body1 = (await res1.json()) as {
        readOnly: boolean
        wmctrlAvailable: boolean
        sessions: Array<Record<string, unknown>>
      }
      assert.equal(body1.readOnly, true)
      assert.equal(body1.wmctrlAvailable, true)
      assert.equal(probeCount, 1)
      assert.equal(body1.sessions.some((s) => "windowId" in s), false, "raw X11 windowId must stay server-side")

      await fetch(`${server.url}api/live/local`)
      assert.equal(probeCount, 1, "TTL cache should avoid re-probing within 3s")

      await fetch(`${server.url}api/live/local?refresh=1`)
      assert.equal(probeCount, 2, "refresh=1 must bypass TTL cache")

      clockMs += 4_000
      // Enriches /api/requests and /api/sessions/:id with localControl
      const reqRes = await fetch(`${server.url}api/requests`)
      assert.equal(reqRes.status, 200)
      const reqBody = (await reqRes.json()) as {
        sessions: Array<{ session: string; localControl?: Record<string, unknown> }>
      }
      const bySes = new Map(reqBody.sessions.map((s) => [s.session, s.localControl]))
      assert.equal(bySes.get("ses-claude-fg")?.focusKind, "window")
      assert.equal(bySes.get("ses-claude-fg")?.canMessage, false)
      assert.equal(bySes.get("ses-claude-bg")?.focusKind, "attach")
      assert.equal(bySes.get("ses-opencode-live")?.canMessage, true)
      assert.equal(bySes.get("ses-opencode-live")?.messageKind, "opencode-run")
      assert.equal(bySes.get("ses-codex-live")?.messageKind, "codex-queue")
      assert.equal(bySes.get("ses-agy-live")?.focusKind, "window")

      const sesRes = await fetch(`${server.url}api/sessions/ses-agy-live`)
      assert.equal(sesRes.status, 200)
      const sesBody = (await sesRes.json()) as { localControl?: { running: boolean; focusKind?: string } }
      assert.equal(sesBody.localControl?.running, true)
      assert.equal(sesBody.localControl?.focusKind, "window")
    } finally {
      await server.close()
    }
  })

  it("enforces CSRF/origin/validation and delegates POST /api/sessions/:id/focus and /message across all 4 IDEs", async () => {
    const store = new MemoryStore()
    await store.init()
    await seedSessions(store)

    const wmctrlFocusCalls: Array<readonly string[]> = []
    const codexCalls: Array<readonly string[]> = []
    const liveSpawnCalls: LocalLiveSpawnInput[] = []
    const terminalSpawnCalls: Array<{ binary: string; args: readonly string[] }> = []

    const liveDeps: LocalLiveSessionsDeps = {
      platform: "linux",
      env: { DISPLAY: ":0", PATH: "/usr/bin" },
      readProcess: makeProcReader(),
      findBinary: (cmd) => `/usr/bin/${cmd}`,
      spawnDetached: (input) => {
        liveSpawnCalls.push(input)
        return { pid: 77701 }
      },
      execCommand: async (binary, args): Promise<LocalLiveExecResult> => {
        if (binary.endsWith("/wmctrl") && args[0] === "-lp") return { ok: true, exitCode: 0, stdout: WMCTRL_OUT, stderr: "" }
        if (binary.endsWith("/wmctrl") && args[0] === "-i") {
          wmctrlFocusCalls.push(args)
          return { ok: true, exitCode: 0, stdout: "", stderr: "" }
        }
        if (binary.endsWith("/claude")) return { ok: true, exitCode: 0, stdout: CLAUDE_AGENTS_OUT, stderr: "" }
        if (binary.endsWith("/opencode")) return { ok: true, exitCode: 0, stdout: OPENCODE_SESSIONS_OUT, stderr: "" }
        if (binary.endsWith("/codex")) {
          codexCalls.push(args)
          return { ok: true, exitCode: 0, stdout: "queued ok", stderr: "" }
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "fail" }
      },
    }

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => NOW_MS,
      liveSessionDeps: liveDeps,
      launcher: {
        platform: "linux",
        resolveBinary: (cmd) => (cmd === "ghostty" ? "/usr/bin/ghostty" : `/usr/bin/${cmd}`),
        spawnProcess: (input) => {
          terminalSpawnCalls.push({ binary: input.binary, args: input.args })
          return { pid: 88802 }
        },
      },
    })
    const origin = server.url.slice(0, -1)
    const headers = { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": server.csrfToken }

    try {
      // Method, CSRF, Origin, unknown key, invalid payload, 413, and 404 guards
      assert.equal((await fetch(`${server.url}api/sessions/ses-claude-fg/focus`)).status, 405)
      assert.equal((await fetch(`${server.url}api/sessions/ses-opencode-live/message`)).status, 405)
      assert.equal(
        (await fetch(`${server.url}api/sessions/ses-claude-fg/focus`, { method: "POST", headers: { Origin: origin } })).status,
        403,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/sessions/ses-opencode-live/message`, {
            method: "POST",
            headers: { ...headers, Origin: "https://evil.example" },
            body: JSON.stringify({ message: "hi" }),
          })
        ).status,
        403,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/sessions/ses-claude-fg/focus`, {
            method: "POST",
            headers,
            body: JSON.stringify({ windowId: "0xdeadbeef" }),
          })
        ).status,
        400,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/sessions/ses-opencode-live/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({ message: "   " }),
          })
        ).status,
        400,
      )
      assert.equal(
        (
          await fetch(`${server.url}api/sessions/ses-opencode-live/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({ message: "a".repeat(17_000) }),
          })
        ).status,
        413,
      )
      assert.equal(
        (await fetch(`${server.url}api/sessions/nonexistent-session/focus`, { method: "POST", headers, body: "{}" })).status,
        404,
      )

      // Focus live Claude interactive window (wmctrl -i -a 0x02400004) and Antigravity window (0x03600004)
      const clFocus = await fetch(`${server.url}api/sessions/ses-claude-fg/focus`, { method: "POST", headers })
      assert.equal(clFocus.status, 200)
      assert.equal(((await clFocus.json()) as { method: string }).method, "window")

      const agFocus = await fetch(`${server.url}api/sessions/ses-agy-live/focus`, { method: "POST", headers, body: "{}" })
      assert.equal(agFocus.status, 200)
      assert.deepEqual(wmctrlFocusCalls, [
        ["-i", "-a", "0x02400004"],
        ["-i", "-a", "0x03600004"],
      ])

      // Focus live Claude background & OpenCode -> portable terminal-attach spawn
      const bgFocus = await fetch(`${server.url}api/sessions/ses-claude-bg/focus`, { method: "POST", headers, body: "{}" })
      assert.equal(bgFocus.status, 200)
      const ocFocus = await fetch(`${server.url}api/sessions/ses-opencode-live/focus`, { method: "POST", headers, body: "{}" })
      assert.equal(ocFocus.status, 200)
      assert.equal(terminalSpawnCalls.length, 2)
      assert.equal(terminalSpawnCalls[0]?.binary, "/usr/bin/ghostty")
      assert.ok(terminalSpawnCalls[0]?.args.join(" ").includes("attach"))
      assert.ok(terminalSpawnCalls[1]?.args.join(" ").includes("--session"))
      assert.equal(terminalSpawnCalls[1]?.args.join(" ").includes("--standalone"), false)

      // Stopped Claude session focus -> 409 (never forks)
      const stoppedFocus = await fetch(`${server.url}api/sessions/ses-claude-stopped/focus`, { method: "POST", headers, body: "{}" })
      assert.equal(stoppedFocus.status, 409)

      // Live messaging: OpenCode & Codex succeed (200), including via proxied http://rattorney.localhost; Claude & Antigravity refuse with 409 (zero forks)
      const ocMsg = await fetch(`${server.url}api/sessions/ses-opencode-live/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "Ship Option 1A" }),
      })
      assert.equal(ocMsg.status, 200)
      assert.deepEqual(liveSpawnCalls[0]?.args, ["run", "--session", "ses-opencode-live", "Ship Option 1A"])

      const proxiedOcMsg = await fetch(`${server.url}api/sessions/ses-opencode-live/message`, {
        method: "POST",
        headers: {
          ...headers,
          Origin: "http://rattorney.localhost",
          "X-Forwarded-Host": "rattorney.localhost",
          "X-Forwarded-Proto": "http",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ message: "Via rattorney.localhost" }),
      })
      assert.equal(proxiedOcMsg.status, 200)
      assert.deepEqual(liveSpawnCalls[1]?.args, ["run", "--session", "ses-opencode-live", "Via rattorney.localhost"])

      const cxMsg = await fetch(`${server.url}api/sessions/ses-codex-live/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "Keep parser strict" }),
      })
      assert.equal(cxMsg.status, 200)
      assert.deepEqual(codexCalls, [["queue", "--thread", "ses-codex-live", "--message", "Keep parser strict", "--resume"]])

      const clMsg = await fetch(`${server.url}api/sessions/ses-claude-fg/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "Should not fork" }),
      })
      assert.equal(clMsg.status, 409)
      const clPayload = (await clMsg.json()) as { error: string; recovery: string }
      assert.equal(clPayload.error, "live_messaging_unsupported")
      assert.match(clPayload.recovery, /Focus window/i)

      const agMsg = await fetch(`${server.url}api/sessions/ses-agy-live/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "Should not fork" }),
      })
      assert.equal(agMsg.status, 409)
      assert.equal(((await agMsg.json()) as { error: string }).error, "live_messaging_unsupported")
    } finally {
      await server.close()
    }
  })

  it("renders honest focus, attach, live-send, and non-forking UI controls across drawer, spotlight, and session rows", () => {
    const prevDoc = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = makeFakeDoc()
    try {
      const baseReq = (overrides: Partial<LiveRequestItem>): LiveRequestItem => ({
        id: "r1",
        messageId: "m1",
        session: "s1",
        ide: "claude-code",
        repoName: "demo",
        title: "Need answer",
        promptPreview: "Need answer",
        phase: "question",
        messageState: "question",
        needsAttention: true,
        awaitingQuestions: ["Which option?"],
        tags: [],
        requirements: [],
        pathsCount: 1,
        paths: ["a.ts"],
        receivedAt: "2026-12-30T11:50:00.000Z",
        updatedAt: "2026-12-30T11:55:00.000Z",
        ...overrides,
      })

      // 1. Running foreground Claude -> Focus window + Copy reply (NO Send reply fork button)
      const claudeCard = renderLiveRequestRespondCard(
        baseReq({
          ide: "claude-code",
          localControl: {
            running: true,
            mode: "interactive",
            status: "busy",
            canFocus: true,
            focusKind: "window",
            canMessage: false,
            unsupportedMessageReason: "No live IPC for foreground Claude TUI.",
          },
        }),
        { onFocusSession: () => {}, onResumeSession: () => {} },
      ) as unknown as FakeEl
      const claudeText = fullText(claudeCard)
      assert.ok(claudeText.includes("Focus window"))
      assert.ok(claudeText.includes("Live · busy"))
      assert.equal(claudeText.includes("Send reply in claude-code"), false)

      // 2. OpenCode live -> Send live to opencode + Attach OpenCode
      const ocCard = renderLiveRequestRespondCard(
        baseReq({
          ide: "opencode",
          localControl: {
            running: true,
            mode: "daemon",
            canFocus: true,
            focusKind: "daemon-attach",
            canMessage: true,
            messageKind: "opencode-run",
          },
        }),
        { onFocusSession: () => {}, onResumeSession: () => {} },
      ) as unknown as FakeEl
      const ocText = fullText(ocCard)
      assert.ok(ocText.includes("Send live to opencode"))
      assert.ok(ocText.includes("Attach OpenCode"))

      // 3. Codex live -> Queue to Codex
      const cxCard = renderLiveRequestRespondCard(
        baseReq({
          ide: "codex",
          localControl: { running: false, mode: "thread", canFocus: false, canMessage: true, messageKind: "codex-queue" },
        }),
        { onFocusSession: () => {}, onResumeSession: () => {} },
      ) as unknown as FakeEl
      assert.ok(fullText(cxCard).includes("Queue to Codex"))

      // 4. Spotlight & active row show Attach session for Claude background
      const bgReq = baseReq({
        ide: "claude-code",
        localControl: { running: true, mode: "background", canFocus: true, focusKind: "attach", canMessage: false },
      })
      const spot = renderLiveAttentionCard(
        bgReq,
        NOW_MS,
        {},
        { onSelectRequest: () => {}, onLoadSession: () => {}, onFocusSession: () => {}, onResumeSession: () => {}, onSelectTask: () => {} },
      ) as unknown as FakeEl
      assert.ok(fullText(spot).includes("Attach session"))
      assert.ok(fullText(spot).includes("Background"))

      const rowList = renderSessionRowList(
        [
          {
            session: "s1",
            ide: "claude-code",
            repoName: "demo",
            messageId: "m1",
            messageState: "working",
            promptPreview: "Running",
            pathsCount: 1,
            paths: ["a.ts"],
            receivedAt: "2026-12-30T11:50:00.000Z",
            updatedAt: "2026-12-30T11:55:00.000Z",
            needsAttentionCount: 0,
            workingCount: 1,
            requests: [bgReq],
            localControl: bgReq.localControl,
          } satisfies LiveSessionGroup,
        ],
        NOW_MS,
        new Map(),
        { onSelectRequest: () => {}, onLoadSession: () => {}, onFocusSession: () => {}, onResumeSession: () => {}, onSelectTask: () => {} },
      ) as unknown as FakeEl
      assert.ok(fullText(rowList).includes("Attach session"))
    } finally {
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
