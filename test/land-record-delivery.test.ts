import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { LogEvent } from "@cmoniq/cmoniq-logging"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { recordMergedPrDelivery } from "../src/core/task-delivery.js"
import {
  gitRecordApprovedCommit,
  MemoryStore,
  runPrePushHook,
  WorkEngine,
  type Store,
  type TaskFilter,
} from "../src/index.js"
import { recordLandedCommitsOnTasks } from "../src/land/land-record-delivery.js"
import { HOOK_NOTED } from "../src/logging/events.js"
import { closeLogger, createRattorneyLogger, setLogger } from "../src/logging/logger.js"
import { reportNote } from "../src/logging/output.js"
import { git, initScratchRepo } from "./cli-helpers.js"

function spyOnListTasks(inner: MemoryStore): {
  readonly store: Store
  readonly listTaskFilters: Array<TaskFilter | undefined>
  listTaskIdsCalls: number
} {
  const listTaskFilters: Array<TaskFilter | undefined> = []
  const state = { listTaskIdsCalls: 0 }
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "listTasks") {
        return (filter?: TaskFilter) => {
          listTaskFilters.push(filter)
          if (!filter || Object.keys(filter).length === 0) {
            throw new Error("unexpected unfiltered full-table listTasks() scan")
          }
          return target.listTasks(filter)
        }
      }
      if (prop === "listTaskIds") {
        return () => {
          state.listTaskIdsCalls += 1
          return target.listTaskIds()
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return {
    store,
    listTaskFilters,
    get listTaskIdsCalls() {
      return state.listTaskIdsCalls
    },
  }
}

test("recordLandedCommitsOnTasks avoids unfiltered listTasks() scans for tagged, session-claimed, and untagged landings (SRQ-RAT-205)", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const baseSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const inner = new MemoryStore()
  const work = new WorkEngine(inner)
  const taggedTask = await work.createTask({ project: "rattorney", title: "Tagged landing task" })
  const claimedTask = await work.createTask({ project: "rattorney", title: "Claimed landing task" })
  assert.equal(taggedTask.ok, true)
  assert.equal(claimedTask.ok, true)
  const taggedId = taggedTask.value!.id
  const claimedId = claimedTask.value!.id
  const shortTagged = deriveShortTaskId(taggedId)

  await work.claimTask({
    taskId: claimedId,
    sessionId: "ses-claim",
    worktree: repo,
    branch: "session/ses-claim",
  })

  // 1. Tagged commit resolves via key-only listTaskIds() + listTasks({ ids }), never unfiltered listTasks().
  writeFileSync(join(repo, "tagged.txt"), "tagged\n", "utf8")
  git(repo, ["add", "tagged.txt"])
  git(repo, ["commit", "-m", `[FIX] <rattorney> {${shortTagged}}: tagged delivery`])
  const taggedSha = git(repo, ["rev-parse", "HEAD"]).trim()

  const taggedSpy = spyOnListTasks(inner)
  const updatedTagged = await recordLandedCommitsOnTasks({
    store: taggedSpy.store,
    gitRoot: repo,
    result: { baseSha, landedSha: taggedSha, landedCommits: [taggedSha], commits: [taggedSha] },
    branch: "session/ses-tagged",
    worktreePath: repo,
    sessionId: "ses-tagged",
  })
  assert.deepEqual(updatedTagged, [taggedId])
  assert.equal(taggedSpy.listTaskIdsCalls, 1)
  assert.deepEqual(taggedSpy.listTaskFilters, [{ ids: [taggedId] }])
  assert.deepEqual((await work.getTask(taggedId))?.delivery?.landedCommits, [taggedSha])

  // 2. Untagged commit with active session uses indexed listTasks({ claimSession }) without listTaskIds().
  writeFileSync(join(repo, "claimed.txt"), "claimed\n", "utf8")
  git(repo, ["add", "claimed.txt"])
  git(repo, ["commit", "-m", "[FIX] <rattorney>: untagged delivery"])
  const claimedSha = git(repo, ["rev-parse", "HEAD"]).trim()

  const claimSpy = spyOnListTasks(inner)
  const updatedClaimed = await recordLandedCommitsOnTasks({
    store: claimSpy.store,
    gitRoot: repo,
    result: { baseSha: taggedSha, landedSha: claimedSha, landedCommits: [claimedSha], commits: [claimedSha] },
    branch: "session/ses-claim",
    worktreePath: repo,
    sessionId: "ses-claim",
  })
  assert.deepEqual(updatedClaimed, [claimedId])
  assert.equal(claimSpy.listTaskIdsCalls, 0)
  assert.deepEqual(claimSpy.listTaskFilters, [{ claimSession: "ses-claim" }])
  assert.deepEqual((await work.getTask(claimedId))?.delivery?.landedCommits, [claimedSha])

  // 3. Untagged commit with no session returns immediately with zero store calls.
  const emptySpy = spyOnListTasks(inner)
  const updatedNone = await recordLandedCommitsOnTasks({
    store: emptySpy.store,
    gitRoot: repo,
    result: { baseSha: taggedSha, landedSha: claimedSha, landedCommits: [claimedSha], commits: [claimedSha] },
    branch: "main",
    worktreePath: repo,
    env: {},
  })
  assert.deepEqual(updatedNone, [])
  assert.equal(emptySpy.listTaskIdsCalls, 0)
  assert.deepEqual(emptySpy.listTaskFilters, [])
})

test("pre-push hook emits clean approved summaries as note (HOOK_NOTED / INFO) and keeps overrides as stderr warning (SRQ-RAT-023)", async (t) => {
  const repo = initScratchRepo()
  const logDir = mkdtempSync(join(tmpdir(), "rattorney-prepush-log-"))
  t.after(() => {
    closeLogger()
    rmSync(repo, { recursive: true, force: true })
    rmSync(logDir, { recursive: true, force: true })
  })

  const store = new MemoryStore()
  const firstSha = git(repo, ["rev-parse", "HEAD"]).trim()
  writeFileSync(join(repo, "ok.txt"), "ok\n", "utf8")
  git(repo, ["add", "ok.txt"])
  git(repo, ["commit", "-m", "approved commit"])
  const approvedSha = git(repo, ["rev-parse", "HEAD"]).trim()
  await gitRecordApprovedCommit(store, repo, { sha: approvedSha })

  const clean = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${approvedSha} refs/heads/main ${firstSha}\n`,
    { RATTORNEY_SESSION_ID: "ses_push" },
  )
  assert.equal(clean.exitCode, 0)
  assert.equal(clean.stderr, undefined)
  assert.match(clean.note ?? "", /\[approved\]/)

  // Verify HOOK_NOTED logs at INFO (zero WARN/ERROR) while still writing the summary to stderr.
  const events: LogEvent[] = []
  const logger = createRattorneyLogger({
    logDir,
    sinks: [{ write: (e) => events.push(e) }],
  })
  setLogger(logger)
  reportNote(clean.note!, HOOK_NOTED)
  assert.equal(events.length, 1)
  assert.equal(events[0]?.level, "INFO")
  assert.equal(events[0]?.event, HOOK_NOTED)

  // Unapproved push with override still emits stderr (routed to HOOK_WARNED / WARN).
  writeFileSync(join(repo, "override.txt"), "override\n", "utf8")
  git(repo, ["add", "override.txt"])
  git(repo, ["commit", "-m", "unapproved override"])
  const overrideSha = git(repo, ["rev-parse", "HEAD"]).trim()
  const overridden = await runPrePushHook(
    store,
    repo,
    `refs/heads/main ${overrideSha} refs/heads/main ${approvedSha}\n`,
    { RATTORNEY_SESSION_ID: "ses_push", RATTORNEY_PUSH_UNAPPROVED: "1" },
  )
  assert.equal(overridden.exitCode, 0)
  assert.equal(overridden.note, undefined)
  assert.match(overridden.stderr ?? "", /Push override set/)
})

test("recordMergedPrDelivery resolves short task IDs via key-only listTaskIds() without full-table listTasks() scan (SRQ-RAT-205)", async () => {
  const inner = new MemoryStore()
  const work = new WorkEngine(inner)
  const created = await work.createTask({ project: "rattorney", title: "Merged PR delivery task" })
  assert.equal(created.ok, true)
  const taskId = created.value!.id
  const shortId = deriveShortTaskId(taskId)
  const sha = "a".repeat(40)

  const spy = spyOnListTasks(inner)
  const outcome = await recordMergedPrDelivery(spy.store, {
    taskId: shortId,
    landedCommits: [sha],
    landedSha: sha,
    prNumber: 77,
    branch: `supervisor/${shortId}`,
    sessionId: "supervisor-bot",
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.value?.id, taskId)
  assert.deepEqual(outcome.value?.delivery?.landedCommits, [sha])
  assert.equal(spy.listTaskIdsCalls, 1)
  assert.deepEqual(spy.listTaskFilters, [])

  const missingSpy = spyOnListTasks(inner)
  const missing = await recordMergedPrDelivery(missingSpy.store, {
    taskId: "t-000000",
    landedCommits: [sha],
    landedSha: sha,
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, "not-found")
  assert.equal(missingSpy.listTaskIdsCalls, 1)
  assert.deepEqual(missingSpy.listTaskFilters, [])
})
