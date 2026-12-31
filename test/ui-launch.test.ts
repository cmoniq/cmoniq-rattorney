import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { deriveShortTaskId } from "../src/core/task-short-id.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { MemoryStore } from "../src/store/memory.js"
import {
  buildTaskLaunchPrompt,
  buildTerminalLaunchArgs,
  inspectLauncher,
  type SpawnSpec,
} from "../src/ui/ide-launcher.js"
import { resolveTaskWorkingDir } from "../src/ui/launch-cwd.js"
import { startRattorneyUiServer } from "../src/ui/server.js"

const tempDirs: string[] = []
function makeTempDir(prefix = "rattorney-launch-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function seedLaunchWorkspace() {
  const workspace = makeTempDir("rattorney-ws-")
  mkdirSync(join(workspace, ".git"), { recursive: true })
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  const pkgDir = join(workspace, "packages", "demo-app")
  mkdirSync(pkgDir, { recursive: true })
  const nestedRepo = join(workspace, "repos", "nested-service")
  mkdirSync(join(nestedRepo, ".git"), { recursive: true })
  const worktreeDir = makeTempDir("rattorney-wt-")

  writeFileSync(
    join(workspace, ".reqcoon", "projects", "demo-app.json"),
    JSON.stringify({ system: { id: "demo-app", prefix: "DMO", root: "../../packages/demo-app" } }),
  )
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "nested-service.json"),
    JSON.stringify({ system: { id: "nested-service", prefix: "NST", root: "../../repos/nested-service" } }),
  )
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "workspace-self.json"),
    JSON.stringify({ system: { id: "workspace-self", prefix: "WKS", root: "../.." } }),
  )

  const store = new MemoryStore()
  await store.init()
  const engine = new WorkEngine(store)

  const hostileTitle = 'Fix $(rm -rf /) & `uname` ; "quoted" task'
  const readyRes = await engine.createTask({
    project: "demo-app",
    title: hostileTitle,
    status: "open",
    chain: "launch-chain",
    body: "Verify safe launch argv handling.",
  })
  assert.equal(readyRes.ok, true)

  const claimedRes = await engine.createTask({
    project: "demo-app",
    title: "Claimed worktree task",
    status: "open",
  })
  assert.equal(claimedRes.ok, true)
  const claimRes = await engine.claimTask({
    taskId: claimedRes.value!.id,
    sessionId: "ses_launch",
    worktree: worktreeDir,
    branch: "session/launch",
    leaseMs: 3_600_000,
  })
  assert.equal(claimRes.ok, true)

  const nestedRes = await engine.createTask({
    project: "nested-service",
    title: "Nested git repo task",
    status: "open",
  })
  assert.equal(nestedRes.ok, true)

  const selfRes = await engine.createTask({
    project: "workspace-self",
    title: "Workspace root task",
    status: "open",
  })
  assert.equal(selfRes.ok, true)

  const unknownRes = await engine.createTask({
    project: "unmapped-project",
    title: "Unmapped project task",
    status: "open",
  })
  assert.equal(unknownRes.ok, true)

  const allTasks = (await store.listTasks()).map((d) => d.value)
  const byId = new Map(allTasks.map((t) => [t.id, t]))

  return {
    workspace,
    nestedRepo,
    worktreeDir,
    store,
    readyTask: byId.get(readyRes.value!.id)!,
    claimedTask: byId.get(claimedRes.value!.id)!,
    nestedTask: byId.get(nestedRes.value!.id)!,
    selfTask: byId.get(selfRes.value!.id)!,
    unknownTask: byId.get(unknownRes.value!.id)!,
  }
}

/**
 * Run an interactive shell wrapper in its own session (`detached: true` -> `setsid`) so
 * `bash -ic` never inherits a parent controlling `/dev/tty` and stops on `SIGTTIN`.
 */
function runDetachedShell(
  binary: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(binary, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", rejectRun)
    child.on("close", (code) => resolveRun({ status: code, stdout, stderr }))
    child.stdin.end(options.input)
  })
}

describe("rattorney UI CSRF-protected IDE session launcher (WF-RAT-03)", () => {
  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })
  it("resolves working directories in priority order: worktree > config > manifest git root", async () => {
    const { workspace, nestedRepo, worktreeDir, readyTask, claimedTask, nestedTask, selfTask, unknownTask } =
      await seedLaunchWorkspace()
    const configOverrideDir = makeTempDir("rattorney-cfg-dir-")
    const env = { RATTORNEY_CONFIG_DIR: makeTempDir("rattorney-empty-cfg-") }

    const wt = resolveTaskWorkingDir(claimedTask, { config: {}, workspaceRoot: workspace, env })
    assert.deepEqual(wt, { ok: true, cwd: worktreeDir, source: "worktree" })

    const mono = resolveTaskWorkingDir(readyTask, { config: {}, workspaceRoot: workspace, env })
    assert.deepEqual(mono, { ok: true, cwd: workspace, source: "project" })

    const nested = resolveTaskWorkingDir(nestedTask, { config: {}, workspaceRoot: workspace, env })
    assert.deepEqual(nested, { ok: true, cwd: nestedRepo, source: "project" })

    const rootSelf = resolveTaskWorkingDir(selfTask, { config: {}, workspaceRoot: workspace, env })
    assert.deepEqual(rootSelf, { ok: true, cwd: workspace, source: "project" })

    const mapped = resolveTaskWorkingDir(unknownTask, {
      config: { projects: { "unmapped-project": configOverrideDir } },
      workspaceRoot: workspace,
      env,
    })
    assert.deepEqual(mapped, { ok: true, cwd: configOverrideDir, source: "config" })

    const missing = resolveTaskWorkingDir(unknownTask, { config: {}, workspaceRoot: workspace, env })
    assert.equal(missing.ok, false)
    if (!missing.ok) {
      assert.equal(missing.error, "cwd_not_found")
      assert.match(missing.recovery, /unmapped-project/)
    }
  })

  it("enforces CSRF, loopback Host/Origin/Sec-Fetch-Site, and launches all four IDEs via safe argv arrays", async () => {
    const { workspace, worktreeDir, store, readyTask, claimedTask, unknownTask } = await seedLaunchWorkspace()
    const spawns: SpawnSpec[] = []
    const fakeBins: Record<string, string> = {
      ghostty: "/usr/bin/ghostty",
      bash: "/bin/bash",
      opencode: "/opt/bin/opencode",
      claude: "/opt/bin/claude",
      agy: "/opt/bin/agy",
      codex: "/opt/bin/codex",
    }

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      env: { CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json", RATTORNEY_CONFIG_DIR: makeTempDir() },
      launcher: {
        workspaceRoot: workspace,
        config: {},
        resolveBinary: (cmd) => fakeBins[cmd],
        spawnProcess: (spec) => {
          spawns.push(spec)
          return { pid: 40000 + spawns.length }
        },
      },
    })

    try {
      // Root HTML carries per-server CSRF meta tag
      const html = await (await fetch(server.url)).text()
      assert.ok(html.includes(`<meta name="rattorney-csrf" content="${server.csrfToken}">`))

      // GET /api/tasks advertises detected launcher capabilities
      const tasksPayload = (await (await fetch(`${server.url}api/tasks`)).json()) as {
        launcher?: { enabled: boolean; terminal?: string; ides: Array<{ id: string; available: boolean }> }
      }
      assert.equal(tasksPayload.launcher?.enabled, true)
      assert.equal(tasksPayload.launcher?.terminal, "ghostty")
      assert.deepEqual(
        tasksPayload.launcher?.ides.map((entry) => [entry.id, entry.available]),
        [
          ["opencode", true],
          ["claude-code", true],
          ["antigravity", true],
          ["codex", true],
        ],
      )

      // Non-POST on /api/launch -> 405 Allow: POST
      const getLaunch = await fetch(`${server.url}api/launch`)
      assert.equal(getLaunch.status, 405)
      assert.equal(getLaunch.headers.get("allow"), "POST")

      // Missing or invalid CSRF token -> 403
      const noCsrf = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId: readyTask.id, ide: "opencode" }),
      })
      assert.equal(noCsrf.status, 403)
      assert.equal(((await noCsrf.json()) as { error: string }).error, "invalid_csrf")

      const badCsrf = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "wrong-token" },
        body: JSON.stringify({ taskId: readyTask.id, ide: "opencode" }),
      })
      assert.equal(badCsrf.status, 403)

      // Cross-origin Origin or Sec-Fetch-Site refused even with valid CSRF token
      const evilOrigin = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": server.csrfToken,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ taskId: readyTask.id, ide: "opencode" }),
      })
      assert.equal(evilOrigin.status, 403)
      assert.equal(((await evilOrigin.json()) as { error: string }).error, "forbidden_origin")

      const wrongPortOrigin = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": server.csrfToken,
          Origin: `http://127.0.0.1:${server.port + 1}`,
        },
        body: JSON.stringify({ taskId: readyTask.id, ide: "opencode" }),
      })
      assert.equal(wrongPortOrigin.status, 403)

      // Proxied http://rattorney.localhost (port 80 and non-default proxy port) allowed only with matching X-Forwarded-Host
      for (const badProxiedHeaders of [
        { Origin: "http://rattorney.localhost" },
        { Origin: "http://rattorney.localhost:9999", "X-Forwarded-Host": "rattorney.localhost", "X-Forwarded-Proto": "http" },
        { Origin: "http://other.localhost", "X-Forwarded-Host": "other.localhost", "X-Forwarded-Proto": "http" },
        { Origin: "http://other.localhost", "X-Forwarded-Host": "rattorney.localhost", "X-Forwarded-Proto": "http" },
        { Origin: "https://rattorney.localhost", "X-Forwarded-Host": "rattorney.localhost", "X-Forwarded-Proto": "http" },
        { Origin: "http://rattorney.localhost", "X-Forwarded-Host": "rattorney.localhost", "X-Forwarded-Proto": "https" },
        {
          Origin: `http://127.0.0.1:${server.port + 1}`,
          "X-Forwarded-Host": `127.0.0.1:${server.port + 1}`,
          "X-Forwarded-Proto": "http",
        },
      ] as ReadonlyArray<Record<string, string>>) {
        const refusedProxied = await fetch(`${server.url}api/launch`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": server.csrfToken,
            "Sec-Fetch-Site": "same-origin",
            ...badProxiedHeaders,
          },
          body: JSON.stringify({ taskId: readyTask.id, ide: "opencode" }),
        })
        assert.equal(refusedProxied.status, 403)
        assert.equal(((await refusedProxied.json()) as { error: string }).error, "forbidden_origin")
      }

      for (const validProxiedHeaders of [
        { Origin: "http://rattorney.localhost", "X-Forwarded-Host": "rattorney.localhost", "X-Forwarded-Proto": "http" },
        { Origin: "http://rattorney.localhost:4176", "X-Forwarded-Host": "rattorney.localhost:4176", "X-Forwarded-Proto": "http" },
      ] as ReadonlyArray<Record<string, string>>) {
        // Passes origin/CSRF guard and reaches body validation (400 unknown IDE without spawning)
        const allowedProxied = await fetch(`${server.url}api/launch`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": server.csrfToken,
            "Sec-Fetch-Site": "same-origin",
            ...validProxiedHeaders,
          },
          body: JSON.stringify({ taskId: readyTask.id, ide: "vim" }),
        })
        assert.equal(allowedProxied.status, 400)
        assert.equal(((await allowedProxied.json()) as { error: string }).error, "unknown_ide")
      }

      const crossSite = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": server.csrfToken,
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ taskId: readyTask.id, ide: "opencode" }),
      })
      assert.equal(crossSite.status, 403)

      // Unknown IDE & unknown task refusals
      const badIde = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": server.csrfToken },
        body: JSON.stringify({ taskId: readyTask.id, ide: "vim" }),
      })
      assert.equal(badIde.status, 400)

      const missingTask = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": server.csrfToken },
        body: JSON.stringify({ taskId: "t-000000", ide: "opencode" }),
      })
      assert.equal(missingTask.status, 404)

      // Unmapped cwd returns 422 with recovery
      const unmapped = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": server.csrfToken },
        body: JSON.stringify({ taskId: unknownTask.id, ide: "opencode" }),
      })
      assert.equal(unmapped.status, 422)
      assert.equal(((await unmapped.json()) as { error: string }).error, "cwd_not_found")
      assert.equal(spawns.length, 0)

      // Valid launches across all four IDEs (with hostile task title & worktree preference)
      const beforeTasks = JSON.stringify((await store.listTasks()).map((d) => d.value))
      const expectedPrompt = buildTaskLaunchPrompt(readyTask)
      const shortId = deriveShortTaskId(readyTask.id)

      const cases: Array<readonly [string, string, string[]]> = [
        ["opencode", "/opt/bin/opencode", ["--prompt", expectedPrompt, workspace]],
        ["claude-code", "/opt/bin/claude", [expectedPrompt]],
        ["antigravity", "/opt/bin/agy", ["--prompt-interactive", expectedPrompt]],
        ["codex", "/opt/bin/codex", [expectedPrompt]],
      ]

      for (const [ide, expectedBin, expectedIdeArgs] of cases) {
        const res = await fetch(`${server.url}api/launch`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": server.csrfToken,
            Origin: `http://127.0.0.1:${server.port}`,
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({ taskId: shortId, ide }),
        })
        assert.equal(res.status, 200, `expected 200 launching ${ide}`)
        const payload = (await res.json()) as { ok: boolean; ide: string; cwd: string; cwdSource: string; terminal: string }
        assert.equal(payload.ok, true)
        assert.equal(payload.ide, ide)
        assert.equal(payload.cwd, workspace)
        assert.equal(payload.cwdSource, "project")
        assert.equal(payload.terminal, "ghostty")

        const lastSpawn: SpawnSpec = spawns[spawns.length - 1]!
        assert.equal(lastSpawn.binary, "/usr/bin/ghostty")
        assert.equal(lastSpawn.cwd, workspace)
        // Static bash wrapper carries no interpolated task text; hostile title stays strictly inside argv
        assert.equal(lastSpawn.args[0], `--working-directory=${workspace}`)
        assert.equal(lastSpawn.args[1], "-e")
        assert.equal(lastSpawn.args[2], "/bin/bash")
        assert.equal(lastSpawn.args[3], "-ic")
        assert.equal(lastSpawn.args[4]?.includes("rm -rf"), false)
        assert.equal(lastSpawn.args[5], "rattorney-launch")
        assert.equal(lastSpawn.args[6], expectedBin)
        assert.deepEqual(lastSpawn.args.slice(7), expectedIdeArgs)
      }

      // Claimed task opens inside its active worktree
      const wtRes = await fetch(`${server.url}api/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": server.csrfToken },
        body: JSON.stringify({ taskId: claimedTask.id, ide: "antigravity" }),
      })
      assert.equal(wtRes.status, 200)
      const wtPayload = (await wtRes.json()) as { cwd: string; cwdSource: string }
      assert.equal(wtPayload.cwd, worktreeDir)
      assert.equal(wtPayload.cwdSource, "worktree")

      // Task store remains completely unmutated
      assert.equal(JSON.stringify((await store.listTasks()).map((d) => d.value)), beforeTasks)
    } finally {
      await server.close()
    }
  })

  it("reports missing binaries/terminals cleanly and supports terminal adapters", () => {
    const none = inspectLauncher({
      config: {},
      resolveBinary: () => undefined,
    })
    assert.equal(none.enabled, true)
    assert.equal(none.terminal, undefined)
    assert.equal(none.ides.every((i) => !i.available), true)

    const disabled = inspectLauncher({ config: { enabled: false }, resolveBinary: () => "/bin/x" })
    assert.deepEqual(disabled, { enabled: false, ides: [] })

    const wezArgs = buildTerminalLaunchArgs("wezterm", "/tmp/work", "/opt/agy", ["--prompt-interactive", "hi"], undefined)
    assert.deepEqual(wezArgs, ["start", "--cwd", "/tmp/work", "--", "/opt/agy", "--prompt-interactive", "hi"])

    const ghosttyNoBash = buildTerminalLaunchArgs("ghostty", "/tmp/work", "/opt/agy", ["--prompt-interactive", "hi"], undefined)
    assert.deepEqual(ghosttyNoBash, [
      "--working-directory=/tmp/work",
      "--wait-after-command=true",
      "-e",
      "/opt/agy",
      "--prompt-interactive",
      "hi",
    ])
  })

  it("keeps launched terminal windows open after both exit 0 and non-zero exits", async () => {
    const isolatedHome = makeTempDir("rattorney-launch-home-")
    const bashEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: isolatedHome }

    const okArgs = buildTerminalLaunchArgs("ghostty", isolatedHome, "/bin/true", [], "/bin/bash")
    assert.equal(okArgs[0], `--working-directory=${isolatedHome}`)
    assert.equal(okArgs[1], "-e")
    assert.equal(okArgs[2], "/bin/bash")
    const okRun = await runDetachedShell(okArgs[2]!, okArgs.slice(3), {
      cwd: isolatedHome,
      env: bashEnv,
      input: "\n",
    })
    assert.equal(okRun.status, 0)
    assert.match(okRun.stdout, /\[rattorney\] \/bin\/true exited with status 0\. Press Enter to close\./)

    const failArgs = buildTerminalLaunchArgs("ghostty", isolatedHome, "/bin/false", [], "/bin/bash")
    const failRun = await runDetachedShell(failArgs[2]!, failArgs.slice(3), {
      cwd: isolatedHome,
      env: bashEnv,
      input: "\n",
    })
    assert.equal(failRun.status, 0)
    assert.match(failRun.stdout, /\[rattorney\] \/bin\/false exited with status 1\. Press Enter to close\./)
  })
})
