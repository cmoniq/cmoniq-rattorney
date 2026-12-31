import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import { UI_HANDOFF_SESSION_ID } from "../src/ui/handoff-routes.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { TaskDetailResponse, TaskOverviewResponse } from "../src/ui/task-overview-model.js"

const BASE_NOW = new Date("2026-12-30T10:00:00.000Z")

async function seedHandoffTasks() {
  const store = new MemoryStore()
  await store.init()
  const engine = new WorkEngine(store)

  const openRes = await engine.createTask({
    project: "rattorney",
    title: "Hand off between human and agent",
    status: "open",
    now: BASE_NOW,
  })
  assert.equal(openRes.ok, true)

  const liveClaimedRes = await engine.createTask({
    project: "rattorney",
    title: "Actively leased task",
    status: "open",
    now: BASE_NOW,
  })
  assert.equal(liveClaimedRes.ok, true)
  assert.equal(
    (
      await engine.claimTask({
        taskId: liveClaimedRes.value!.id,
        sessionId: "ses_live_worker",
        leaseMs: 60 * 60 * 1000,
        now: BASE_NOW,
      })
    ).ok,
    true,
  )

  const expiredClaimRes = await engine.createTask({
    project: "rattorney",
    title: "Expired lease ongoing task",
    status: "open",
    now: BASE_NOW,
  })
  assert.equal(expiredClaimRes.ok, true)
  assert.equal(
    (
      await engine.claimTask({
        taskId: expiredClaimRes.value!.id,
        sessionId: "ses_stale_worker",
        leaseMs: 1_000,
        now: new Date(BASE_NOW.getTime() - 60_000),
      })
    ).ok,
    true,
  )

  const closedRes = await engine.createTask({
    project: "rattorney",
    title: "Already resolved task",
    status: "open",
    now: BASE_NOW,
  })
  assert.equal(closedRes.ok, true)
  assert.equal(
    (await engine.closeTask({ taskId: closedRes.value!.id, resolution: "completed", now: BASE_NOW })).ok,
    true,
  )

  return {
    store,
    engine,
    openTask: openRes.value!,
    liveClaimedTask: liveClaimedRes.value!,
    expiredClaimTask: expiredClaimRes.value!,
    closedTask: closedRes.value!,
  }
}

describe("rattorney UI narrow CSRF-guarded handoff actions (SRQ-RAT-214, WF-RAT-02)", () => {
  it("records, updates, and clears handoffs via POST/DELETE /api/tasks/:id/handoff with immediate cache refresh", async () => {
    const { store, openTask, expiredClaimTask } = await seedHandoffTasks()
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => BASE_NOW.getTime(),
      localHost: "workstation-a",
      cacheTasks: true,
    })

    try {
      const headers = {
        "Content-Type": "application/json",
        "X-CSRF-Token": server.csrfToken,
        Origin: `http://127.0.0.1:${server.port}`,
        "Sec-Fetch-Site": "same-origin",
      }

      // Prime the task cache first so immediate refresh after mutation is verified.
      const beforeList = (await (await fetch(`${server.url}api/tasks`)).json()) as TaskOverviewResponse
      assert.equal(beforeList.localHost, "workstation-a")
      assert.equal(beforeList.counts.humanHandoff, 0)

      // 1. POST sets a human handoff by short ID.
      const shortId = deriveShortTaskId(openTask.id)
      const postHuman = await fetch(`${server.url}api/tasks/${encodeURIComponent(shortId)}/handoff`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: "human",
          summary: "Approve firewall rule on build-host",
          host: "build-host",
          note: "SSH into build-host and verify port 8787.",
        }),
      })
      assert.equal(postHuman.status, 200)
      const humanBody = (await postHuman.json()) as TaskDetailResponse & { ok: boolean }
      assert.equal(humanBody.ok, true)
      assert.equal(humanBody.localHost, "workstation-a")
      assert.equal(humanBody.task.handoff?.to, "human")
      assert.equal(humanBody.task.handoff?.summary, "Approve firewall rule on build-host")
      assert.equal(humanBody.task.handoff?.host, "build-host")
      assert.equal(humanBody.task.handoff?.fromSession, UI_HANDOFF_SESSION_ID)
      assert.equal(humanBody.task.effectiveStatus, "blocked")
      assert.ok(humanBody.task.holdReasons.includes("human-handoff"))
      assert.ok(humanBody.task.notes.some((n) => n.kind === "handoff" && n.text.includes("port 8787")))

      // Immediate cached GET /api/tasks reflects the update without waiting for TTL.
      const midList = (await (await fetch(`${server.url}api/tasks`)).json()) as TaskOverviewResponse
      assert.equal(midList.counts.humanHandoff, 1)
      assert.deepEqual(midList.hosts, [{ name: "build-host", count: 1 }])

      // 2. POST updates handoff back to agent on workstation-a with a future UTC timestamp.
      const postAgent = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: "agent",
          summary: "Firewall open — re-run integration suite",
          host: "workstation-a",
          after: "2026-12-30T14:00:00Z",
        }),
      })
      assert.equal(postAgent.status, 200)
      const agentBody = (await postAgent.json()) as TaskDetailResponse & { ok: boolean }
      assert.equal(agentBody.task.handoff?.to, "agent")
      assert.equal(agentBody.task.handoff?.host, "workstation-a")
      assert.equal(agentBody.task.handoff?.after, "2026-12-30T14:00:00Z")
      assert.equal(agentBody.task.effectiveStatus, "waiting")
      assert.ok(agentBody.task.holdReasons.includes("handoff-wait"))

      // 3. Expired-lease ongoing task hands off cleanly without `force: true` and returns to `open`.
      const postExpired = await fetch(`${server.url}api/tasks/${encodeURIComponent(expiredClaimTask.id)}/handoff`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          to: "agent",
          summary: "Previous session timed out; continue from last commit",
          host: "workstation-a",
        }),
      })
      assert.equal(postExpired.status, 200)
      const expiredBody = (await postExpired.json()) as TaskDetailResponse & { ok: boolean }
      assert.equal(expiredBody.task.status, "open")
      assert.equal(expiredBody.task.claimActive, false)
      assert.equal(expiredBody.task.handoff?.to, "agent")

      // 4. DELETE clears structured handoff cleanly and updates cache immediately.
      const delRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "DELETE",
        headers: {
          "X-CSRF-Token": server.csrfToken,
          Origin: `http://127.0.0.1:${server.port}`,
          "Sec-Fetch-Site": "same-origin",
        },
      })
      assert.equal(delRes.status, 200)
      const delBody = (await delRes.json()) as TaskDetailResponse & { ok: boolean }
      assert.equal(delBody.ok, true)
      assert.equal(delBody.localHost, "workstation-a")
      assert.equal(delBody.task.handoff, undefined)
      assert.equal(delBody.task.effectiveStatus, "open")

      const afterList = (await (await fetch(`${server.url}api/tasks`)).json()) as TaskOverviewResponse
      assert.equal(afterList.counts.humanHandoff, 0)
      assert.equal(afterList.counts.agentHandoff, 1) // expiredClaimTask still carries agent handoff
    } finally {
      await server.close()
    }
  })

  it("enforces CSRF, same-origin, active-lease 409 fencing, strict body allowlist, and keeps all other routes 405", async () => {
    const { store, openTask, liveClaimedTask, closedTask } = await seedHandoffTasks()
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => BASE_NOW.getTime(),
      localHost: "workstation-a",
    })

    try {
      const validHeaders = {
        "Content-Type": "application/json",
        "X-CSRF-Token": server.csrfToken,
        Origin: `http://127.0.0.1:${server.port}`,
        "Sec-Fetch-Site": "same-origin",
      }

      // Wrong HTTP method on /handoff -> 405 Allow: POST, DELETE
      const getHandoff = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`)
      assert.equal(getHandoff.status, 405)
      assert.equal(getHandoff.headers.get("allow"), "POST, DELETE")

      // Missing / wrong CSRF -> 403
      const noCsrf = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: "human", summary: "Check build" }),
      })
      assert.equal(noCsrf.status, 403)
      assert.equal(((await noCsrf.json()) as { error: string }).error, "invalid_csrf")

      const noCsrfDelete = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "DELETE",
      })
      assert.equal(noCsrfDelete.status, 403)

      // Cross-origin / cross-site -> 403
      const evilOrigin = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers: { ...validHeaders, Origin: "https://evil.example" },
        body: JSON.stringify({ to: "human", summary: "Check build" }),
      })
      assert.equal(evilOrigin.status, 403)
      assert.equal(((await evilOrigin.json()) as { error: string }).error, "forbidden_origin")

      const crossSite = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "DELETE",
        headers: { "X-CSRF-Token": server.csrfToken, "Sec-Fetch-Site": "cross-site" },
      })
      assert.equal(crossSite.status, 403)

      // Unknown fields (including `force: true` or `wakeUp`!) rejected with 400
      const unknownField = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "agent", summary: "Bypass fence", force: true }),
      })
      assert.equal(unknownField.status, 400)
      assert.equal(((await unknownField.json()) as { error: string }).error, "unknown_fields")

      // Empty summary / invalid after / invalid status -> 400
      const badSummary = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "human", summary: "   " }),
      })
      assert.equal(badSummary.status, 400)

      const badAfter = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "agent", summary: "Later", after: "next-tuesday" }),
      })
      assert.equal(badAfter.status, 400)

      // Oversized payload > 16 KiB -> 413
      const hugeRes = await fetch(`${server.url}api/tasks/${encodeURIComponent(openTask.id)}/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "agent", summary: "Big", note: "x".repeat(20_000) }),
      })
      assert.equal(hugeRes.status, 413)

      // Unknown task -> 404
      const missingRes = await fetch(`${server.url}api/tasks/t-000000/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "agent", summary: "Nope" }),
      })
      assert.equal(missingRes.status, 404)

      // Terminal task -> 400 on both POST and DELETE
      const terminalPost = await fetch(`${server.url}api/tasks/${encodeURIComponent(closedTask.id)}/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "human", summary: "Should fail" }),
      })
      assert.equal(terminalPost.status, 400)

      const terminalDel = await fetch(`${server.url}api/tasks/${encodeURIComponent(closedTask.id)}/handoff`, {
        method: "DELETE",
        headers: { "X-CSRF-Token": server.csrfToken },
      })
      assert.equal(terminalDel.status, 400)

      // Active live lease -> 409 Conflict on both POST and DELETE (never passes force: true)
      const fencedPost = await fetch(`${server.url}api/tasks/${encodeURIComponent(liveClaimedTask.id)}/handoff`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ to: "human", summary: "Interrupt live worker" }),
      })
      assert.equal(fencedPost.status, 409)
      const fencedPostJson = (await fencedPost.json()) as { error: string; detail: string }
      assert.equal(fencedPostJson.error, "task_fenced")
      assert.match(fencedPostJson.detail, /ses_live_worker/)

      const fencedDel = await fetch(`${server.url}api/tasks/${encodeURIComponent(liveClaimedTask.id)}/handoff`, {
        method: "DELETE",
        headers: { "X-CSRF-Token": server.csrfToken },
      })
      assert.equal(fencedDel.status, 409)
      assert.equal(((await fencedDel.json()) as { error: string }).error, "task_fenced")

      // Non-handoff store routes remain strictly 405 (including snooze!)
      for (const path of [
        `api/tasks/${encodeURIComponent(openTask.id)}/snooze`,
        `api/tasks/${encodeURIComponent(openTask.id)}/veto`,
        `api/tasks/${encodeURIComponent(openTask.id)}/close`,
        `api/tasks/${encodeURIComponent(openTask.id)}`,
        "api/tasks",
      ]) {
        const res = await fetch(`${server.url}${path}`, {
          method: "POST",
          headers: validHeaders,
          body: JSON.stringify({}),
        })
        assert.equal(res.status, 405, `expected 405 on POST /${path}`)
      }
    } finally {
      await server.close()
    }
  })

  it("mutation clients (action-client, handoff-client, launch-dispatch) send Accept: application/json and handle non-JSON/empty responses safely", async () => {
    const prevDoc = (globalThis as { document?: unknown }).document
    const prevFetch = globalThis.fetch
    ;(globalThis as { document?: unknown }).document = {
      querySelector: (selector: string) =>
        selector === 'meta[name="rattorney-csrf"]' ? { content: "csrf-test-token" } : null,
    }
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    const html502Response = () =>
      new Response("<!doctype html><html><body>502 Bad Gateway</body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    try {
      const actionClient = (await import(new URL("../page/action-client.js", import.meta.url).href)) as {
        resolveParkedConflict: (id: string, keep: "remote" | "local") => Promise<{
          ok: boolean
          status?: number
          error?: string
          detail?: string
        }>
        closeLiveRequest: (id: string, payload: { kind: "accepted" | "superseded" }) => Promise<{
          ok: boolean
          status?: number
          error?: string
          detail?: string
        }>
      }
      const handoffClient = (await import(new URL("../page/handoff-client.js", import.meta.url).href)) as {
        submitTaskHandoff: (
          taskId: string,
          payload: { to: "human" | "agent"; summary: string },
        ) => Promise<{ ok: boolean; status?: number; detail?: string }>
        clearTaskHandoff: (taskId: string) => Promise<{ ok: boolean; status?: number; detail?: string }>
      }
      const launchDispatch = (await import(new URL("../page/launch-dispatch.js", import.meta.url).href)) as {
        executeInteractiveLaunch: (input: {
          selectedTasks: readonly { id: string; shortId: string; title: string; project: string }[]
          ide: string
          chosenModel: string
          effort: ""
          mode: "default"
          extraInstructions: string
          promptText: string
          promptEdited: boolean
          handoverResolution: "keep-handoff"
          handoverSummary: string
        }) => Promise<{ ok: boolean; error?: string }>
      }

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          headers: (init?.headers ?? {}) as Record<string, string>,
        })
        return html502Response()
      }) as typeof fetch

      const conflictRes = await actionClient.resolveParkedConflict("tasks/task%3A1", "remote")
      assert.equal(conflictRes.ok, false)
      assert.equal(conflictRes.status, 502)
      assert.doesNotMatch(conflictRes.detail ?? "", /JSON\.parse|Unexpected token/i)
      assert.match(conflictRes.detail ?? "", /502/)

      const submitHandoffRes = await handoffClient.submitTaskHandoff("task:1", { to: "human", summary: "Review" })
      assert.equal(submitHandoffRes.ok, false)
      assert.equal(submitHandoffRes.status, 502)
      assert.doesNotMatch(submitHandoffRes.detail ?? "", /JSON\.parse|Unexpected token/i)
      assert.match(submitHandoffRes.detail ?? "", /502/)

      const clearHandoffRes = await handoffClient.clearTaskHandoff("task:1")
      assert.equal(clearHandoffRes.ok, false)
      assert.equal(clearHandoffRes.status, 502)
      assert.doesNotMatch(clearHandoffRes.detail ?? "", /JSON\.parse|Unexpected token/i)
      assert.match(clearHandoffRes.detail ?? "", /502/)

      const launchRes = await launchDispatch.executeInteractiveLaunch({
        selectedTasks: [{ id: "task:1", shortId: "t-111111", title: "Fix bug", project: "rattorney" }],
        ide: "opencode",
        chosenModel: "",
        effort: "",
        mode: "default",
        extraInstructions: "",
        promptText: "",
        promptEdited: false,
        handoverResolution: "keep-handoff",
        handoverSummary: "",
      })
      assert.equal(launchRes.ok, false)
      assert.doesNotMatch(launchRes.error ?? "", /JSON\.parse|Unexpected token/i)
      assert.match(launchRes.error ?? "", /502/)

      assert.equal(calls.length, 4)
      for (const call of calls) {
        assert.equal(call.headers["Accept"], "application/json", `expected Accept header on ${call.method} ${call.url}`)
      }
      assert.equal(calls[2]?.headers["Content-Type"], undefined, "DELETE without body should not set Content-Type")

      // Empty 503 response & structured JSON 502 response
      globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch
      const empty503 = await actionClient.closeLiveRequest("req-1", { kind: "accepted" })
      assert.equal(empty503.ok, false)
      assert.equal(empty503.status, 503)
      assert.doesNotMatch(empty503.detail ?? "", /JSON\.parse|Unexpected end/i)
      assert.match(empty503.detail ?? "", /503/)

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: "upstream_unavailable",
            detail: "rattorney is not running or is restarting — wait a moment and try again.",
          }),
          { status: 502, headers: { "Content-Type": "application/json; charset=utf-8" } },
        )) as typeof fetch
      const json502 = await actionClient.resolveParkedConflict("tasks/task%3A1", "remote")
      assert.equal(json502.ok, false)
      assert.equal(json502.status, 502)
      assert.equal(json502.error, "upstream_unavailable")
      assert.match(json502.detail ?? "", /restarting/)
    } finally {
      globalThis.fetch = prevFetch
      ;(globalThis as { document?: unknown }).document = prevDoc
    }
  })
})
