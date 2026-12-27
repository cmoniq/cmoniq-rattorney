import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import type { Task } from "../src/core/work-model.js"
import { inspectLauncher, launchTasksInIde, type SpawnSpec } from "../src/ui/ide-launcher.js"
import { NODE_EXEC_KEEP_OPEN_SCRIPT } from "../src/ui/launch-args.js"
import { resolveTaskWorkingDir } from "../src/ui/launch-cwd.js"
import {
  buildMacTerminalCommandScript,
  findExecutable,
  prepareTerminalLaunch,
  quotePosixArg,
  resolveTerminal,
} from "../src/ui/launch-terminal.js"

const tempDirs: string[] = []
function makeTempDir(prefix = "rattorney-port-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTask(project: string, title = "Sample task"): Task {
  const now = "2026-12-27T14:00:00.000Z"
  return {
    id: `task:2026-12-27T14-00-00-000Z-${project.replace(/[^a-z0-9]/gi, "x")}`,
    schemaVersion: 1,
    type: "task",
    title,
    status: "open",
    project,
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "Task body.",
    createdAt: now,
    updatedAt: now,
  }
}

describe("rattorney UI launcher portability for external pack installers", () => {
  it("resolves standalone git repos and child workspace dirs without .reqcoon manifests, while blocking traversal", () => {
    const emptyCfgEnv = { RATTORNEY_CONFIG_DIR: makeTempDir("rattorney-empty-cfg-") }
    const root = makeTempDir("rattorney-standalone-")
    const repo = join(root, "my-app")
    const nestedSrc = join(repo, "src", "api")
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(nestedSrc, { recursive: true })
    const siblingRepo = join(root, "other-service")
    mkdirSync(join(siblingRepo, ".git"), { recursive: true })

    // 1. Running inside a standalone git repo (or deep subdir) matches repo basename without .reqcoon
    const fromSubdir = resolveTaskWorkingDir(makeTask("my-app"), {
      config: {},
      cwd: nestedSrc,
      env: emptyCfgEnv,
    })
    assert.deepEqual(fromSubdir, { ok: true, cwd: repo, source: "project" })

    // 2. Running in a parent workspace folder resolves direct child repo matching task.project
    const fromParent = resolveTaskWorkingDir(makeTask("other-service"), {
      config: {},
      cwd: root,
      env: emptyCfgEnv,
    })
    assert.deepEqual(fromParent, { ok: true, cwd: siblingRepo, source: "project" })

    // 3. Explicit ui.launch.workspace_root also resolves direct child repo without .reqcoon
    const fromConfigWs = resolveTaskWorkingDir(makeTask("my-app"), {
      config: { workspace_root: root },
      cwd: makeTempDir("rattorney-unrelated-"),
      env: emptyCfgEnv,
    })
    assert.deepEqual(fromConfigWs, { ok: true, cwd: repo, source: "project" })

    // 4. Path-traversal project names are refused loudly (fail closed)
    for (const hostile of ["../other-service", "sub/dir", "..", ".hidden"]) {
      const refused = resolveTaskWorkingDir(makeTask(hostile), {
        config: {},
        cwd: repo,
        env: emptyCfgEnv,
      })
      assert.equal(refused.ok, false, `expected traversal project "${hostile}" to be refused`)
      if (!refused.ok) assert.equal(refused.error, "cwd_not_found")
    }
  })

  it("supports macOS Terminal.app fallback via self-cleaning, shell-safe .command scripts", () => {
    const darwinBins: Record<string, string> = {
      open: "/usr/bin/open",
      claude: "/opt/homebrew/bin/claude",
    }
    const info = inspectLauncher({
      platform: "darwin",
      config: {},
      resolveBinary: (cmd) => darwinBins[cmd],
    })
    assert.equal(info.enabled, true)
    assert.equal(info.terminal, "terminal-app")
    assert.equal(info.ides.find((i) => i.id === "claude-code")?.available, true)

    // Refuses NUL bytes in POSIX quoting
    assert.throws(() => quotePosixArg("bad\0arg"), /NUL byte/)

    // Execute a generated macOS .command script under real /bin/sh with hostile arguments
    const workDir = makeTempDir("rattorney-mac-cwd-")
    const scriptTmp = makeTempDir("rattorney-mac-tmp-")
    const probeBin = join(workDir, "echo-argv.sh")
    writeFileSync(
      probeBin,
      '#!/bin/sh\nfor a in "$@"; do printf "ARG:[%s]\\n" "$a"; done\nexit "$PROBE_EXIT"\n',
      { mode: 0o755 },
    )
    chmodSync(probeBin, 0o755)

    const hostileArg = 'Fix $(touch pwned) & `uname` ; "quoted" \'single\''
    const prepared = prepareTerminalLaunch({
      terminal: { name: "terminal-app", binary: "/usr/bin/open" },
      cwd: workDir,
      ideBinary: probeBin,
      ideArgs: [hostileArg],
      env: {},
      resolveBinary: () => undefined,
      platform: "darwin",
      tempBaseDir: scriptTmp,
    })

    assert.equal(prepared.binary, "/usr/bin/open")
    assert.equal(prepared.args[0], "-a")
    assert.equal(prepared.args[1], "Terminal")
    const commandFile = prepared.args[2]!
    assert.ok(commandFile.endsWith(".command"))
    assert.equal(statSync(commandFile).mode & 0o777, 0o700)
    assert.match(readFileSync(commandFile, "utf8"), /Press Enter to close/)

    // Run generated .command script with exit 0: verifies zero expansion, self-cleanup, and keep-open prompt
    const okRun = spawnSync("/bin/sh", [commandFile], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PROBE_EXIT: "0" },
      input: "\n",
      encoding: "utf8",
    })
    assert.equal(okRun.status, 0)
    assert.ok(okRun.stdout.includes(`ARG:[${hostileArg}]`), "hostile argument must pass literally without shell expansion")
    assert.equal(existsSync(join(workDir, "pwned")), false, "command substitution must never execute")
    assert.equal(existsSync(commandFile), false, ".command script must remove itself on execution")
    assert.match(okRun.stdout, /exited with status 0\. Press Enter to close\./)

    // Also verify non-zero exit keeps the window open and reports the exact status
    const failScript = join(scriptTmp, "fail.command")
    writeFileSync(failScript, buildMacTerminalCommandScript(workDir, probeBin, ["x"]), { mode: 0o700 })
    const failRun = spawnSync("/bin/sh", [failScript], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PROBE_EXIT: "7" },
      input: "\n",
      encoding: "utf8",
    })
    assert.equal(failRun.status, 0)
    assert.match(failRun.stdout, /exited with status 7\. Press Enter to close\./)
  })

  it("supports Windows Terminal (wt) with Node argv keep-open wrapper and PATHEXT binary discovery", () => {
    const winBinDir = makeTempDir("rattorney-win-bin-")
    const wtExe = join(winBinDir, "wt.exe")
    const claudeCmd = join(winBinDir, "claude.cmd")
    writeFileSync(wtExe, "stub")
    writeFileSync(claudeCmd, "stub")

    const winEnv = {
      PATH: winBinDir,
      PATHEXT: ".EXE;.CMD;.BAT",
      RATTORNEY_CONFIG_DIR: makeTempDir("rattorney-win-cfg-"),
    }
    assert.equal(findExecutable("wt", winEnv, "win32"), wtExe)
    assert.equal(findExecutable("claude", winEnv, "win32"), claudeCmd)

    const resolvedOverride = resolveTerminal(
      { terminal: "wt.exe" },
      winEnv,
      (cmd, e) => findExecutable(cmd, e, "win32"),
      "win32",
    )
    assert.deepEqual(resolvedOverride, { name: "wt", binary: wtExe })

    const root = makeTempDir("rattorney-win-ws-")
    const repo = join(root, "win-app")
    mkdirSync(join(repo, ".git"), { recursive: true })
    const spawns: SpawnSpec[] = []
    const res = launchTasksInIde(
      [makeTask("win-app", 'Fix $(calc) & "quotes"')],
      "claude-code",
      {},
      {
        platform: "win32",
        env: winEnv,
        cwd: repo,
        config: {},
        nodeBinary: process.execPath,
        spawnProcess: (spec) => {
          spawns.push(spec)
          return { pid: 7777 }
        },
      },
    )
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.terminal, "wt")
      assert.equal(res.cwd, repo)
    }
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0]!.binary, wtExe)
    assert.deepEqual(spawns[0]!.args.slice(0, 6), [
      "-d",
      repo,
      "--",
      process.execPath,
      "-e",
      NODE_EXEC_KEEP_OPEN_SCRIPT,
    ])
    assert.equal(spawns[0]!.args[6], "--")
    assert.equal(spawns[0]!.args[7], claudeCmd)

    // Execute NODE_EXEC_KEEP_OPEN_SCRIPT live on exit 0 and exit 3 to prove keep-open & literal argv
    const okNode = spawnSync(
      process.execPath,
      ["-e", NODE_EXEC_KEEP_OPEN_SCRIPT, "--", process.execPath, "-e", "process.exit(0)"],
      { input: "\n", encoding: "utf8" },
    )
    assert.equal(okNode.status, 0)
    assert.match(okNode.stdout, /exited with status 0\. Press Enter to close\./)

    const failNode = spawnSync(
      process.execPath,
      ["-e", NODE_EXEC_KEEP_OPEN_SCRIPT, "--", process.execPath, "-e", "process.exit(3)"],
      { input: "\n", encoding: "utf8" },
    )
    assert.equal(failNode.status, 0)
    assert.match(failNode.stdout, /exited with status 3\. Press Enter to close\./)
  })
})
