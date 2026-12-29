import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  deriveShortTaskId,
  MemoryStore,
  runCli,
  startRattorneyHttpServer,
  WorkEngine,
  type SuperviseTaskView,
} from "../src/index.js"
import { landBranch } from "../src/land/land-branch.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import { gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { createWorktreeTemplate, initStandardWorktreeFixture } from "./git-worktree-template.js"
import { runCliCapture } from "./work-cli-helpers.js"

/**
 * Proves SRQ-RAT-205 and SRQ-RAT-206 (`t-e29cfb`):
 * - Multi-commit rebased landing returns post-rebase `landedCommits` (oldest first) alongside
 *   `landedSha` and records both on the task delivery record.
 * - Merged pull requests (multi-commit rebase and single-commit squash) record base-branch
 *   `landedCommits` + `landedSha` via CLI (`task record-merge`) and HTTP (`POST /tasks/:id/delivery/merged`),
 *   refusing invalid SHAs, empty lists, duplicates, or lists not ending in `landedSha`.
 * - Isolated hookless landing (`--isolated-no-hooks --expect-head <sha>`) skips all 4 repo hook
 *   phases (`before`, `after_rebase`, `after`, `after_unlocked`), enforces pinned HEAD and
 *   commit-approval checks, refuses moved remote base without silent re-rebase, and records
 *   `landedCommits`, while default `rattorney land` keeps running hooks unchanged.
 */

const SHA_1 = "1111111111111111111111111111111111111111"
const SHA_2 = "2222222222222222222222222222222222222222"
const SHA_3 = "3333333333333333333333333333333333333333"
const FULL_KEY = "full-delivery-key-01"
const SUP_READ_KEY = "sup-read-delivery-key-02"

const TEMPLATE = createWorktreeTemplate("rattorney-isolated-land-", (fixture) =>
  initStandardWorktreeFixture(fixture),
)

function gitAt(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnvironment(), encoding: "utf8" }).trim()
}

function commitFile(cwd: string, name: string, content: string, message: string): string {
  writeFileSync(join(cwd, name), content, "utf8")
  gitAt(cwd, "add", name)
  gitAt(cwd, "commit", "-q", "-m", message)
  return gitAt(cwd, "rev-parse", "HEAD")
}

function advanceOriginMain(remoteBare: string, primaryRepo: string, file: string): string {
  const prevBranch = gitAt(primaryRepo, "rev-parse", "--abbrev-ref", "HEAD")
  assert.equal(prevBranch, "main")
  const sha = commitFile(primaryRepo, file, `upstream-${file}\n`, `upstream advance ${file}`)
  gitAt(primaryRepo, "push", "-q", "origin", "main")
  assert.equal(gitAt(remoteBare, "rev-parse", "refs/heads/main"), sha)
  return sha
}

test("multi-commit rebased landing returns post-rebase landedCommits oldest-first and records them on task delivery (SRQ-RAT-205)", async (t) => {
  const fixture = TEMPLATE.clone(t, true)
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({
    project: "rattorney",
    title: "Multi-commit rebased task",
    verification: [{ check: "Passes tests", status: "passed" }],
  })
  assert.equal(created.ok, true)
  const taskId = created.value!.id
  const shortId = deriveShortTaskId(taskId)

  // Add 2 more commits tagged with the task (fixture already has 1 initial feature commit).
  const preSha1 = commitFile(fixture.worktree, "part1.txt", "one\n", `[FEAT] <rattorney> {${shortId}}: part one`)
  const preSha2 = commitFile(fixture.worktree, "part2.txt", "two\n", `[FEAT] <rattorney> {${shortId}}: part two`)
  const preSha3 = commitFile(fixture.worktree, "part3.txt", "three\n", `[FIX] <rattorney> {${shortId}}: part three`)

  // Approve every branch commit in the store so `rattorney land` CLI passes commit gate.
  const branchCommits = gitAt(fixture.worktree, "rev-list", "--reverse", "origin/main..HEAD").split("\n")
  for (const sha of branchCommits) {
    await gitRecordApprovedCommit(store, fixture.worktree, {
      sha,
      requestId: "req_land_205",
      sessionId: "ses_land_205",
    })
  }

  // Advance origin/main so landing MUST rebase every commit to a brand-new SHA.
  const upstreamBefore = advanceOriginMain(fixture.remote, fixture.repo, "other-session.txt")

  const prevCwd = process.cwd()
  process.chdir(fixture.worktree)
  let captured: { code: number; out: string; err: string }
  try {
    captured = await runCliCapture(["land", "--keep-worktree", "--json"], store)
  } finally {
    process.chdir(prevCwd)
  }
  assert.equal(captured.code, 0, captured.err)
  const payload = JSON.parse(captured.out) as {
    ok: boolean
    landedSha: string
    landedCommits: string[]
    commits: string[]
  }
  assert.equal(payload.ok, true)

  // Post-rebase landedCommits on origin/main must be 4 commits (1 fixture + 3 tagged), all rewritten.
  const expectedAll = gitAt(fixture.repo, "rev-list", "--reverse", `${upstreamBefore}..origin/main`).split("\n")
  assert.equal(expectedAll.length, 4)
  assert.deepEqual(payload.landedCommits, expectedAll)
  assert.equal(payload.landedSha, expectedAll[expectedAll.length - 1])
  for (const pre of [preSha1, preSha2, preSha3]) {
    assert.ok(!payload.landedCommits.includes(pre), "post-rebase SHAs must replace pre-rebase SHAs")
  }

  // The tagged task delivery record holds strictly its 3 post-rebase commits oldest-first + tip landedSha.
  const updatedTask = await work.getTask(taskId)
  assert.ok(updatedTask?.delivery)
  assert.deepEqual(updatedTask.delivery.landedCommits, expectedAll.slice(1))
  assert.equal(updatedTask.delivery.landedSha, expectedAll[3])
  assert.equal(updatedTask.delivery.landedCommits?.at(-1), updatedTask.delivery.landedSha)

  // Task still closes cleanly on main after post-land recording.
  const prevCloseCwd = process.cwd()
  process.chdir(fixture.repo)
  try {
    const closed = await work.closeTask({ taskId })
    assert.equal(closed.ok, true, closed.detail)
  } finally {
    process.chdir(prevCloseCwd)
  }
})

test("merged pull requests record base-branch landedCommits oldest-first via CLI and HTTP and refuse invalid inputs (SRQ-RAT-205)", async () => {
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const rebaseTask = await work.createTask({ project: "marvin", title: "PR rebased 3 commits" })
  const squashTask = await work.createTask({ project: "marvin", title: "PR squashed 1 commit" })
  assert.equal(rebaseTask.ok, true)
  assert.equal(squashTask.ok, true)
  const rebaseId = rebaseTask.value!.id
  const rebaseShort = deriveShortTaskId(rebaseId)
  const squashId = squashTask.value!.id

  // 1. CLI `task record-merge` records multi-commit rebased PR oldest-first by shortId.
  const cliOk = await runCliCapture(
    ["task", "record-merge", rebaseShort, "--commits", `${SHA_1},${SHA_2},${SHA_3}`, "--pr", "17"],
    store,
  )
  assert.equal(cliOk.code, 0, cliOk.err)
  const cliDelivery = JSON.parse(cliOk.out) as {
    landedSha: string
    landedCommits: string[]
    mergedPr?: { number?: number }
  }
  assert.deepEqual(cliDelivery.landedCommits, [SHA_1, SHA_2, SHA_3])
  assert.equal(cliDelivery.landedSha, SHA_3)
  assert.equal(cliDelivery.mergedPr?.number, 17)

  // 2. CLI refuses empty list, invalid SHA, duplicate SHA, and mismatched --landed-sha.
  assert.equal((await runCliCapture(["task", "record-merge", rebaseShort, "--commits", ""], store)).code, 1)
  assert.equal((await runCliCapture(["task", "record-merge", rebaseShort, "--commits", "not-a-sha"], store)).code, 1)
  assert.equal((await runCliCapture(["task", "record-merge", rebaseShort, "--commits", "abc1234"], store)).code, 1)
  assert.equal((await runCliCapture(["task", "record-merge", rebaseShort, "--commits", `${SHA_1},${SHA_1}`], store)).code, 1)
  assert.equal(
    (await runCliCapture(["task", "record-merge", rebaseShort, "--commits", `${SHA_1},${SHA_2}`, "--landed-sha", SHA_1], store)).code,
    1,
  )

  // 3. Explicit `task delivery` checkpoint validates landedCommits on close/activate and refuses bad shapes.
  const checkpointTask = await work.createTask({ project: "rattorney", title: "Checkpoint validation" })
  const cpId = checkpointTask.value!.id
  const claimed = await work.claimTask({ taskId: cpId, sessionId: "ses_cp", branch: "b", worktree: "/tmp/wt" })
  const opts = { sessionId: "ses_cp", attempt: claimed.value!.claim!.attempt }

  assert.equal(
    (await work.updateTask(cpId, {
      delivery: { next: "verify", branch: "b", worktree: "/tmp/wt", headSha: SHA_1, landedCommits: [SHA_1] },
    }, opts)).ok,
    false,
  )
  assert.equal(
    (await work.updateTask(cpId, {
      delivery: { next: "close", branch: "b", worktree: "/tmp/wt", headSha: SHA_1, landedSha: SHA_2, landedCommits: [] },
    }, opts)).ok,
    false,
  )
  assert.equal(
    (await work.updateTask(cpId, {
      delivery: { next: "close", branch: "b", worktree: "/tmp/wt", headSha: SHA_1, landedSha: SHA_2, landedCommits: [SHA_1, "bad"] },
    }, opts)).ok,
    false,
  )
  assert.equal(
    (await work.updateTask(cpId, {
      delivery: { next: "close", branch: "b", worktree: "/tmp/wt", headSha: SHA_1, landedSha: SHA_1, landedCommits: [SHA_1, SHA_2] },
    }, opts)).ok,
    false,
  )
  const validCp = await work.updateTask(cpId, {
    delivery: { next: "close", branch: "b", worktree: "/tmp/wt", headSha: SHA_2, landedSha: SHA_2, landedCommits: [SHA_1, SHA_2] },
  }, opts)
  assert.equal(validCp.ok, true, validCp.detail)
  assert.deepEqual(validCp.value?.delivery?.landedCommits, [SHA_1, SHA_2])

  // 4. HTTP `POST /tasks/:id/delivery/merged` records squashed PR and exposes it on `/supervise/tasks/:id`.
  const server = await startRattorneyHttpServer({
    store,
    token: FULL_KEY,
    superviseReadToken: SUP_READ_KEY,
    host: "127.0.0.1",
    port: 0,
  })
  try {
    const authHeader = (key: string) => ({ Authorization: ["Bearer", key].join(" "), "Content-Type": "application/json" })
    // Unauthenticated -> 401; supervise-read -> 403.
    const unauth = await fetch(`${server.url}/tasks/${encodeURIComponent(squashId)}/delivery/merged`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ landedCommits: [SHA_3] }),
    })
    assert.equal(unauth.status, 401)

    const forbidden = await fetch(`${server.url}/tasks/${encodeURIComponent(squashId)}/delivery/merged`, {
      method: "POST",
      headers: authHeader(SUP_READ_KEY),
      body: JSON.stringify({ landedCommits: [SHA_3] }),
    })
    assert.equal(forbidden.status, 403)

    // Invalid payloads -> 400.
    for (const badBody of [
      { landedCommits: [] },
      { landedCommits: ["short"] },
      { landedCommits: [SHA_1, SHA_2], landedSha: SHA_1 },
    ]) {
      const badRes = await fetch(`${server.url}/tasks/${encodeURIComponent(squashId)}/delivery/merged`, {
        method: "POST",
        headers: authHeader(FULL_KEY),
        body: JSON.stringify(badBody),
      })
      assert.equal(badRes.status, 400)
    }

    // Valid squashed PR -> 200 and visible via `/supervise/tasks/:id`.
    const okRes = await fetch(`${server.url}/tasks/${encodeURIComponent(squashId)}/delivery/merged`, {
      method: "POST",
      headers: authHeader(FULL_KEY),
      body: JSON.stringify({ landedCommits: [SHA_3], prNumber: 29, branch: "pr/supervisor-29" }),
    })
    assert.equal(okRes.status, 200)
    const okJson = (await okRes.json()) as { delivery: { landedSha: string; landedCommits: string[] } }
    assert.deepEqual(okJson.delivery.landedCommits, [SHA_3])
    assert.equal(okJson.delivery.landedSha, SHA_3)

    const supRes = await fetch(`${server.url}/supervise/tasks/${deriveShortTaskId(squashId)}`, {
      headers: { Authorization: ["Bearer", SUP_READ_KEY].join(" ") },
    })
    assert.equal(supRes.status, 200)
    const supJson = (await supRes.json()) as { task: SuperviseTaskView }
    assert.deepEqual(supJson.task.delivery?.landedCommits, [SHA_3])
    assert.equal(supJson.task.delivery?.landedSha, SHA_3)
  } finally {
    await server.close()
  }
})

test("isolated hookless land skips all 4 repo hooks, verifies pinned HEAD and approval, and refuses moved base without silent re-rebase (SRQ-RAT-206)", async (t) => {
  const fixture = TEMPLATE.clone(t, true)
  const store = new MemoryStore()
  const work = new WorkEngine(store)
  const created = await work.createTask({ project: "rattorney", title: "Isolated worker task" })
  const taskId = created.value!.id
  const shortId = deriveShortTaskId(taskId)

  // Install repo hooks across ALL 4 phases that would fail loudly and write marker files if run.
  const markerBefore = join(fixture.root, "hook-before.ran")
  const markerAfterRebase = join(fixture.root, "hook-after-rebase.ran")
  const markerAfter = join(fixture.root, "hook-after.ran")
  const markerAfterUnlocked = join(fixture.root, "hook-after-unlocked.ran")
  mkdirSync(join(fixture.worktree, ".rattorney"), { recursive: true })
  writeFileSync(
    join(fixture.worktree, ".rattorney", "land.json"),
    JSON.stringify(
      {
        before: [`echo ran > ${markerBefore} && exit 9`],
        after_rebase: [`echo ran > ${markerAfterRebase} && exit 9`],
        after: [`echo ran > ${markerAfter}`],
        after_unlocked: [`echo ran > ${markerAfterUnlocked}`],
      },
      null,
      2,
    ),
  )
  gitAt(fixture.worktree, "add", ".rattorney/land.json")
  gitAt(fixture.worktree, "commit", "-q", "-m", `[FEAT] <rattorney> {${shortId}}: add trap hooks`)
  const pinnedHead = commitFile(
    fixture.worktree,
    "isolated.txt",
    "verified in container\n",
    `[FEAT] <rattorney> {${shortId}}: isolated change`,
  )

  // 1. CLI refuses --isolated-no-hooks without --expect-head (exit 2).
  const prevCwd = process.cwd()
  process.chdir(fixture.worktree)
  try {
    assert.equal(await runCli(["land", "--isolated-no-hooks"], store), 2)
    assert.equal(await runCli(["land", "--isolated-no-hooks", "--expect-head", "not-a-sha"], store), 2)
  } finally {
    process.chdir(prevCwd)
  }

  // 2. Mismatched --expect-head is refused before pushing or running any hook.
  const mismatch = await landBranch({
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: true,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => [],
    isolatedNoHooks: true,
    expectHead: SHA_1,
    stamp: "2026-12-28",
  })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.problems.join("\n"), /does not match expected pinned SHA/)

  // 3. Unapproved commit is still refused in isolated mode when commitGateEnabled is true.
  const unapproved = await landBranch({
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    dryRun: false,
    keepWorktree: true,
    isPrimaryCheckout: false,
    commitFormatEnabled: false,
    commitGateEnabled: true,
    documentationWarningEnabled: false,
    checkCommitFormat: () => [],
    checkLedger: () => ["not approved in ledger"],
    isolatedNoHooks: true,
    expectHead: pinnedHead,
    stamp: "2026-12-28",
  })
  assert.equal(unapproved.ok, false)
  assert.match(unapproved.problems.join("\n"), /not approved in the ledger/)

  // 4. Approve all commits, then advance origin/main to prove isolated mode refuses moved base
  //    WITHOUT silently re-rebasing or changing HEAD!
  const approveAll = async () => {
    for (const sha of gitAt(fixture.worktree, "rev-list", "--reverse", "origin/main..HEAD").split("\n")) {
      await gitRecordApprovedCommit(store, fixture.worktree, {
        sha,
        requestId: "req_iso_206",
        sessionId: "ses_iso_206",
      })
    }
  }
  await approveAll()
  advanceOriginMain(fixture.remote, fixture.repo, "raced.txt")

  process.chdir(fixture.worktree)
  let movedOut: { code: number; out: string; err: string }
  try {
    movedOut = await runCliCapture(
      ["land", "--isolated-no-hooks", "--expect-head", pinnedHead, "--keep-worktree", "--json"],
      store,
    )
  } finally {
    process.chdir(prevCwd)
  }
  assert.equal(movedOut.code, 1)
  assert.match(movedOut.out, /refuses to silently re-rebase/)
  assert.equal(gitAt(fixture.worktree, "rev-parse", "HEAD"), pinnedHead, "HEAD must remain untouched")
  assert.equal(existsSync(markerBefore), false)
  assert.equal(existsSync(markerAfterRebase), false)

  // 5. Worker rebases in isolated worktree, re-approves, and lands with the new pinned HEAD.
  gitAt(fixture.worktree, "fetch", "origin", "main")
  gitAt(fixture.worktree, "rebase", "-q", "origin/main")
  const rebasedHead = gitAt(fixture.worktree, "rev-parse", "HEAD")
  assert.notEqual(rebasedHead, pinnedHead)
  await approveAll()

  const baseBeforePush = gitAt(fixture.repo, "rev-parse", "origin/main")
  process.chdir(fixture.worktree)
  let isolatedOk: { code: number; out: string; err: string }
  try {
    isolatedOk = await runCliCapture(
      ["land", "--isolated-no-hooks", "--expect-head", rebasedHead, "--keep-worktree", "--json"],
      store,
    )
  } finally {
    process.chdir(prevCwd)
  }
  assert.equal(isolatedOk.code, 0, isolatedOk.err)
  const parsed = JSON.parse(isolatedOk.out) as { ok: boolean; landedSha: string; landedCommits: string[]; afterRuns: unknown[] }
  assert.equal(parsed.ok, true)
  assert.equal(parsed.landedSha, rebasedHead)
  assert.deepEqual(parsed.afterRuns, [])
  const expectedOnMain = gitAt(fixture.repo, "rev-list", "--reverse", `${baseBeforePush}..origin/main`).split("\n")
  assert.equal(expectedOnMain.length, 3)
  assert.deepEqual(parsed.landedCommits, expectedOnMain)

  // Zero of the 4 hook phases ran!
  assert.equal(existsSync(markerBefore), false, "before hook must not run")
  assert.equal(existsSync(markerAfterRebase), false, "after_rebase hook must not run")
  assert.equal(existsSync(markerAfter), false, "after hook must not run")
  assert.equal(existsSync(markerAfterUnlocked), false, "after_unlocked hook must not run")

  // Task delivery recorded the 2 tagged post-rebase commits oldest-first.
  const taskAfter = await work.getTask(taskId)
  assert.deepEqual(taskAfter?.delivery?.landedCommits, expectedOnMain.slice(1))
  assert.equal(taskAfter?.delivery?.landedSha, rebasedHead)
})

test("default rattorney land without --isolated-no-hooks keeps running repository hooks unchanged (SRQ-RAT-206)", async (t) => {
  const fixture = TEMPLATE.clone(t, true)
  const markerBefore = join(fixture.root, "default-before.ran")
  const markerAfter = join(fixture.root, "default-after.ran")
  const markerAfterUnlocked = join(fixture.root, "default-after-unlocked.ran")
  mkdirSync(join(fixture.worktree, ".rattorney"), { recursive: true })
  writeFileSync(
    join(fixture.worktree, ".rattorney", "land.json"),
    JSON.stringify(
      {
        before: [`echo ok > ${markerBefore}`],
        after: [`echo ok > ${markerAfter}`],
        after_unlocked: [`echo ok > ${markerAfterUnlocked}`],
      },
      null,
      2,
    ),
  )
  gitAt(fixture.worktree, "add", ".rattorney/land.json")
  gitAt(fixture.worktree, "commit", "-q", "-m", "configure default hooks")

  const store = new MemoryStore()
  for (const sha of gitAt(fixture.worktree, "rev-list", "--reverse", "origin/main..HEAD").split("\n")) {
    await gitRecordApprovedCommit(store, fixture.worktree, {
      sha,
      requestId: "req_default_206",
      sessionId: "ses_default_206",
    })
  }
  const prevCwd = process.cwd()
  process.chdir(fixture.worktree)
  let out: { code: number; out: string; err: string }
  try {
    out = await runCliCapture(["land", "--keep-worktree", "--json"], store)
  } finally {
    process.chdir(prevCwd)
  }
  assert.equal(out.code, 0, out.err)
  assert.equal(readFileSync(markerBefore, "utf8").trim(), "ok")
  assert.equal(readFileSync(markerAfter, "utf8").trim(), "ok")
  assert.equal(readFileSync(markerAfterUnlocked, "utf8").trim(), "ok")
})
