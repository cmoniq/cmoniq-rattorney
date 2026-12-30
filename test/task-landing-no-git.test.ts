import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  deriveShortTaskId,
  MemoryStore,
  startRattorneyHttpServer,
  WorkEngine,
} from "../src/index.js"

const FULL_KEY = "full-key-no-git-close-01"
const SUP_KEY = "sup-key-no-git-close-02"

test("remote supervise close completes a merged-PR task when git is absent from PATH (OCI container ENOENT)", async (t) => {
  const emptyBinDir = mkdtempSync(join(tmpdir(), "rattorney-no-git-bin-"))
  const workDir = mkdtempSync(join(tmpdir(), "rattorney-no-git-cwd-"))
  t.after(() => {
    rmSync(emptyBinDir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  })

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({
    project: "board",
    title: "PR task closed on git-less OCI server",
    worktree: workDir,
    verification: [{ check: "ci passes", status: "pending" }],
  })
  assert.equal(created.ok, true)
  const shortId = deriveShortTaskId(created.value!.id)

  const server = await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    superviseToken: SUP_KEY,
    host: "127.0.0.1",
    port: 0,
  })
  t.after(() => server.close())

  const mergeSha = "8".repeat(40)
  const headSha = "1".repeat(40)
  const mergeRes = await fetch(`${server.url}/supervise/tasks/${shortId}/delivery/merged`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SUP_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      landedCommits: [mergeSha],
      landedSha: mergeSha,
      headSha,
      prNumber: 1,
      branch: `supervisor/${shortId}`,
      sessionId: "supervisor-agent",
    }),
  })
  assert.equal(mergeRes.status, 200)

  const savedPath = process.env.PATH
  process.env.PATH = emptyBinDir
  try {
    const closeRes = await fetch(`${server.url}/supervise/tasks/${shortId}/close`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SUP_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resolution: "completed", force: true }),
    })
    const body = (await closeRes.json()) as { task?: { status?: string; resolution?: string }; error?: { message?: string } }
    assert.equal(closeRes.status, 200, `expected 200 without git in PATH, got ${closeRes.status}: ${JSON.stringify(body)}`)
    assert.equal(body.task?.status, "resolved")
    assert.equal(body.task?.resolution, "completed")
  } finally {
    process.env.PATH = savedPath
  }
})

test("landingBlocker still refuses a task with supersededAttempts when git is absent from PATH", async (t) => {
  const emptyBinDir = mkdtempSync(join(tmpdir(), "rattorney-no-git-bin-"))
  const workDir = mkdtempSync(join(tmpdir(), "rattorney-no-git-cwd-"))
  t.after(() => {
    rmSync(emptyBinDir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  })

  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({
    project: "board",
    title: "Superseded task without git",
    worktree: workDir,
  })
  assert.equal(created.ok, true)
  const taskId = created.value!.id
  const stored = await store.getTask(taskId)
  assert.ok(stored)
  await store.putTask({
    ...stored.value,
    supersededAttempts: [
      {
        commit: "a".repeat(40),
        replacement: "b".repeat(40),
        reason: "replaced",
        sessionId: "review",
        at: new Date().toISOString(),
      },
    ],
  })

  const savedPath = process.env.PATH
  process.env.PATH = emptyBinDir
  try {
    const closed = await work.closeTask({ taskId, resolution: "completed", force: true })
    assert.equal(closed.ok, false)
    assert.equal(closed.reason, "unlanded")
    assert.equal(closed.detail, "Cannot confirm replacement commits without main.")
  } finally {
    process.env.PATH = savedPath
  }
})
