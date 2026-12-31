import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  deriveShortTaskId,
  handleRattorneyMcpRequest,
  MAX_TASK_LINKS,
  MemoryStore,
  RATTORNEY_MCP_TOOLS,
  RequestContractEngine,
  startRattorneyHttpServer,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
  type SuperviseTaskView,
} from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

const FULL_KEY = "full-key-links-test-01"
const SUP_READ_KEY = "sup-read-key-links-test-02"
const SUP_KEY = "sup-write-key-links-test-03"
const DECIDE_KEY = "decide-key-links-test-04"

const TEST_CATALOG = {
  focusProfiles: { "batch-implement": ["domain:general-development"] },
  abilities: ["domain:general-development", "domain:testing-and-reliability"],
}

describe("Task.links — generic external task links (SRQ-RAT-229)", () => {
  it("enforces bounded 20-link cap, http(s)-only URLs, strict allowlist, key upsert/delete, fencing, and terminal/vetoed reconciliation", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store, undefined, { readCatalog: () => TEST_CATALOG })
    const t0 = new Date("2026-12-31T10:00:00.000Z")

    const created = await work.createTask({ project: "example", title: "Link target task", now: t0 })
    assert.ok(created.ok && created.value)
    const taskId = created.value.id

    // Reject non-http(s) URLs (javascript:, data:, file:, malformed)
    for (const badUrl of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://files.example/build.tar.gz",
      "not-a-url",
      "https://example.com/has space",
    ]) {
      const res = await work.upsertTaskLink(
        taskId,
        { key: "bad-url", kind: "pr", label: "Bad URL", url: badUrl },
        { now: t0 },
      )
      assert.equal(res.ok, false, `must reject URL ${badUrl}`)
      assert.equal(res.reason, "invalid-target")
      assert.ok(res.violations && res.violations.length > 0)
    }

    // Reject unknown keys (including caller-supplied updatedAt), bad key, bad kind, bad state, blank label
    const badPayloads: unknown[] = [
      { key: "pr-1", kind: "pr", label: "PR #1", url: "https://git.example/pr/1", updatedAt: "2020-01-01T00:00:00Z" },
      { key: "pr-1", kind: "pr", label: "PR #1", url: "https://git.example/pr/1", extra: true },
      { key: "bad/slash", kind: "pr", label: "Slash", url: "https://git.example/pr/1" },
      { key: "UpperCase", kind: "pr", label: "Upper", url: "https://git.example/pr/1" },
      { key: "pr-1", kind: "unknown-kind", label: "Bad kind", url: "https://git.example/pr/1" },
      { key: "pr-1", kind: "pr", label: "   ", url: "https://git.example/pr/1" },
      { key: "pr-1", kind: "pr", label: "PR #1", url: "https://git.example/pr/1", state: "bogus" },
    ]
    for (const payload of badPayloads) {
      const res = await work.upsertTaskLink(taskId, payload, { now: t0 })
      assert.equal(res.ok, false, `must reject ${JSON.stringify(payload)}`)
      assert.equal(res.reason, "invalid-target")
    }

    // Upsert up to MAX_TASK_LINKS (20) distinct links
    for (let i = 1; i <= MAX_TASK_LINKS; i += 1) {
      const res = await work.upsertTaskLink(
        taskId,
        {
          key: `link-${i}`,
          kind: i % 2 === 0 ? "ci" : "pr",
          label: `Artifact #${i}`,
          url: `https://git.example/org/repo/items/${i}`,
          state: "open",
        },
        { now: new Date(t0.getTime() + i * 1000) },
      )
      assert.ok(res.ok && res.value, `link #${i} should succeed`)
      assert.equal(res.value.links?.length, i)
    }

    // Updating an existing key at 20 links succeeds in place without growing the array
    const tUpdate = new Date("2026-12-31T10:05:00.000Z")
    const updated = await work.upsertTaskLink(
      taskId,
      {
        key: "link-1",
        kind: "pr",
        label: "PR #1 (merged)",
        url: "https://git.example/org/repo/items/1",
        state: "merged",
      },
      { now: tUpdate },
    )
    assert.ok(updated.ok && updated.value)
    assert.equal(updated.value.links?.length, MAX_TASK_LINKS)
    assert.equal(updated.value.links?.[0]?.state, "merged")
    assert.equal(updated.value.links?.[0]?.label, "PR #1 (merged)")
    assert.equal(updated.value.links?.[0]?.updatedAt, tUpdate.toISOString())

    // Adding a 21st distinct key is refused loudly
    const overflow = await work.upsertTaskLink(
      taskId,
      { key: "link-21", kind: "doc", label: "Overflow", url: "https://docs.example/21" },
      { now: tUpdate },
    )
    assert.equal(overflow.ok, false)
    assert.equal(overflow.reason, "invalid-target")
    assert.match(overflow.detail ?? "", /at most 20/)

    // Remove one link key, then add link-21 succeeds
    const removed = await work.removeTaskLink(taskId, "link-20", { now: tUpdate })
    assert.ok(removed.ok && removed.value)
    assert.equal(removed.value.links?.length, MAX_TASK_LINKS - 1)

    const missingRemove = await work.removeTaskLink(taskId, "nonexistent-key", { now: tUpdate })
    assert.equal(missingRemove.ok, false)
    assert.equal(missingRemove.reason, "not-found")

    // Active-claim lease fencing: foreign session cannot mutate links on an actively claimed task
    const claimed = await work.claimTask({ taskId, sessionId: "ses-holder", now: tUpdate })
    assert.ok(claimed.ok && claimed.value)
    const fenced = await work.upsertTaskLink(
      taskId,
      { key: "link-21", kind: "review", label: "Review", url: "https://review.example/1" },
      { sessionId: "ses-other", now: new Date(tUpdate.getTime() + 1000) },
    )
    assert.equal(fenced.ok, false)
    assert.equal(fenced.reason, "fenced")

    // Holder session can upsert with matching sessionId + attempt
    const byHolder = await work.upsertTaskLink(
      taskId,
      { key: "link-21", kind: "review", label: "Review", url: "https://review.example/1", state: "pending" },
      { sessionId: "ses-holder", attempt: claimed.value.claim!.attempt, now: new Date(tUpdate.getTime() + 2000) },
    )
    assert.ok(byHolder.ok && byHolder.value)

    // Vetoed task still permits link state reconciliation without altering veto
    const vetoed = await work.recordVeto({ taskId, reason: "Hold for review", now: new Date(tUpdate.getTime() + 3000) })
    assert.ok(vetoed.ok)
    const release = await work.releaseTask({ taskId, sessionId: "ses-holder", now: new Date(tUpdate.getTime() + 4000) })
    assert.ok(release.ok)
    const onVetoed = await work.upsertTaskLink(
      taskId,
      { key: "link-21", kind: "review", label: "Review", url: "https://review.example/1", state: "closed" },
      { now: new Date(tUpdate.getTime() + 5000) },
    )
    assert.ok(onVetoed.ok && onVetoed.value)
    assert.ok(onVetoed.value.veto, "veto stays intact")

    // Terminal task still permits post-merge link state updates without altering status
    const closed = await work.closeTask({
      taskId,
      resolution: "completed",
      force: true,
      now: new Date(tUpdate.getTime() + 6000),
    })
    assert.ok(closed.ok)
    const postMerge = await work.upsertTaskLink(
      taskId,
      { key: "link-2", kind: "pr", label: "PR #2", url: "https://git.example/org/repo/items/2", state: "merged" },
      { now: new Date(tUpdate.getTime() + 7000) },
    )
    assert.ok(postMerge.ok && postMerge.value)
    assert.equal(postMerge.value.status, "resolved")
    assert.equal(postMerge.value.links?.find((l) => l.key === "link-2")?.state, "merged")
  })

  it("supports CLI task link set/remove, Markdown show, and MCP update_task/get_task/list_tasks", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store, undefined, { readCatalog: () => TEST_CATALOG })
    const engine = new RequestContractEngine(store)
    const created = await work.createTask({ project: "example", title: "CLI and MCP links" })
    assert.ok(created.ok && created.value)
    const shortId = deriveShortTaskId(created.value.id)

    // CLI task link set (using short task ID)
    const setRes = await runCliCapture(
      [
        "task", "link", "set", shortId,
        "--key", "pr-42",
        "--kind", "pr",
        "--label", "PR #42",
        "--url", "https://git.example/org/repo/pulls/42",
        "--state", "open",
        "--session", "ses-cli",
      ],
      store,
    )
    assert.equal(setRes.code, 0, setRes.err)
    assert.match(setRes.out, /"key": "pr-42"/)

    // CLI task show --md renders External links section
    const showMd = await runCliCapture(["task", "show", shortId, "--md"], store)
    assert.equal(showMd.code, 0, showMd.err)
    assert.match(showMd.out, /## External links/)
    assert.match(showMd.out, /\[pr\] PR #42 \(open\): https:\/\/git\.example\/org\/repo\/pulls\/42/)

    // CLI task link set rejects javascript: URL
    const badCli = await runCliCapture(
      [
        "task", "link", "set", shortId,
        "--key", "xss",
        "--kind", "other",
        "--label", "XSS",
        "--url", "javascript:alert(1)",
        "--session", "ses-cli",
      ],
      store,
    )
    assert.equal(badCli.code, 1)
    assert.match(badCli.err, /http:\/\/ or https:\/\//)

    // MCP update_task schema advertises upsertLinks and removeLinkKeys
    const updateTool = RATTORNEY_MCP_TOOLS.find((t) => t.name === "update_task")
    assert.ok(updateTool)
    const props = (updateTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    assert.ok("upsertLinks" in props && "removeLinkKeys" in props)

    const deps: RattorneyMcpDeps = { engine, work, store, defaultSession: "ses-mcp" }
    const mcpUpsert = (await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "update_task",
          arguments: {
            id: shortId,
            session: "ses-mcp",
            upsertLinks: [
              { key: "rev-7", kind: "review", label: "Review #7", url: "https://review.example/7", state: "pending" },
            ],
          },
        },
      },
      deps,
    )) as JsonRpcResponse
    assert.ok(!mcpUpsert.error)

    const mcpGet = (await handleRattorneyMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_task", arguments: { id: shortId } },
      },
      deps,
    )) as JsonRpcResponse
    const text = ((mcpGet.result as { content: Array<{ text: string }> }).content[0]?.text) ?? ""
    assert.match(text, /"key": "pr-42"/)
    assert.match(text, /"key": "rev-7"/)

    // CLI task link remove
    const removeRes = await runCliCapture(
      ["task", "link", "remove", shortId, "--key", "pr-42", "--session", "ses-cli"],
      store,
    )
    assert.equal(removeRes.code, 0, removeRes.err)
    const afterRemove = await work.getTask(created.value.id)
    assert.deepEqual(afterRemove?.links?.map((l) => l.key), ["rev-7"])
  })

  it("enforces /supervise/tasks/:id/links/:key token authorization (401/403), validation (400), fencing (409), and read surfacing", async () => {
    const store = new MemoryStore()
    const work = new WorkEngine(store, undefined, { readCatalog: () => TEST_CATALOG })
    const clock = { now: new Date("2026-12-31T11:00:00.000Z") }
    const created = await work.createTask({ project: "example", title: "Supervise HTTP links", now: clock.now })
    assert.ok(created.ok && created.value)
    const taskId = created.value.id
    const shortId = deriveShortTaskId(taskId)

    const srv = await startRattorneyHttpServer({
      store,
      token: FULL_KEY,
      superviseReadToken: SUP_READ_KEY,
      superviseToken: SUP_KEY,
      decideToken: DECIDE_KEY,
      port: 0,
      now: () => clock.now,
    })

    try {
      const linkUrl = `${srv.url}/supervise/tasks/${shortId}/links/pr-99`
      const payload = {
        kind: "pr",
        label: "PR #99",
        url: "https://git.example/org/repo/pulls/99",
        state: "open",
      }

      // Unauthenticated -> 401
      const unauth = await fetch(linkUrl, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      assert.equal(unauth.status, 401)

      // supervise-read and decide -> 403
      for (const token of [SUP_READ_KEY, DECIDE_KEY]) {
        const forbidden = await fetch(linkUrl, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(payload),
        })
        assert.equal(forbidden.status, 403)
      }

      // supervise token -> 200 upsert
      const okPut = await fetch(linkUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      assert.equal(okPut.status, 200)
      const putBody = (await okPut.json()) as { task: SuperviseTaskView }
      assert.equal(putBody.task.links?.length, 1)
      assert.equal(putBody.task.links?.[0]?.key, "pr-99")
      assert.equal(putBody.task.links?.[0]?.updatedAt, clock.now.toISOString())

      // supervise-read sees links on GET /supervise/tasks/:id
      const readRes = await fetch(`${srv.url}/supervise/tasks/${shortId}`, {
        headers: { authorization: `Bearer ${SUP_READ_KEY}` },
      })
      assert.equal(readRes.status, 200)
      const readBody = (await readRes.json()) as { task: SuperviseTaskView }
      assert.equal(readBody.task.links?.[0]?.label, "PR #99")

      // Mismatched body key vs path key -> 400
      const mismatch = await fetch(linkUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ...payload, key: "other-key" }),
      })
      assert.equal(mismatch.status, 400)

      // javascript: URL -> 400
      const badScheme = await fetch(linkUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ...payload, url: "javascript:void(0)" }),
      })
      assert.equal(badScheme.status, 400)

      // Active claim lease fencing -> 409 when foreign caller attempts PUT or DELETE
      const claimed = await work.claimTask({ taskId, sessionId: "ses-active", now: clock.now })
      assert.ok(claimed.ok)
      const fencedPut = await fetch(linkUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${SUP_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ ...payload, state: "merged", sessionId: "ses-wrong" }),
      })
      assert.equal(fencedPut.status, 409)

      // Matching sessionId + attempt succeeds on DELETE
      const okDelete = await fetch(
        `${linkUrl}?sessionId=ses-active&attempt=${claimed.value!.claim!.attempt}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${SUP_KEY}` },
        },
      )
      assert.equal(okDelete.status, 200)
      const delBody = (await okDelete.json()) as { task: SuperviseTaskView }
      assert.equal(delBody.task.links, undefined)
    } finally {
      await srv.close()
    }
  })
})
