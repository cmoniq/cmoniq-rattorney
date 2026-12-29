import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { checkLedgerViaBin, findLedgerViaBin } from "../src/cli/land-ledger-bin.js"
import { runReqflectCommand } from "../src/cli/reqflect-command.js"
import {
  clearRequirementHashCache,
  readRequirementTextHashes,
  readRequirementTextHashesAsync,
} from "../src/core/requirement-hashes.js"
import { resolveReqflectBinary } from "../src/reqflect-runtime.js"
import { defaultDiscoverCliModels } from "../src/ui/launch-models.js"
import { findExecutable, NODE_EXEC_KEEP_OPEN_SCRIPT } from "../src/ui/launch-terminal.js"

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

function makeTempDir(prefix = "rattorney-win-cmd-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setTempEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(() => {
  clearRequirementHashCache()
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  savedEnv.clear()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("Cross-platform Windows executable resolution in rattorney launcher", () => {
  it("ignores extensionless POSIX stubs in favor of .cmd shims on win32", () => {
    const binDir = makeTempDir("rattorney-win-find-")
    writeFileSync(join(binDir, "claude"), "#!/bin/sh\n")
    writeFileSync(join(binDir, "claude.cmd"), "@ECHO OFF\r\n")

    const found = findExecutable("claude", { PATH: binDir, PATHEXT: ".EXE;.CMD;.BAT" }, "win32")
    assert.equal(found, join(binDir, "claude.cmd"))
  })
})

describe("Windows .cmd shim execution across rattorney subprocess call sites", { skip: process.platform !== "win32" }, () => {
  it("resolves reqcoon.cmd in readRequirementTextHashes and readRequirementTextHashesAsync", async () => {
    const root = makeTempDir()
    const binDir = join(root, "dir with spaces (1)")
    mkdirSync(binDir, { recursive: true })

    writeFileSync(join(binDir, "reqcoon"), "#!/bin/sh\nexit 99\n")
    writeFileSync(
      join(binDir, "fake-reqcoon.js"),
      `process.stdout.write(JSON.stringify({ items: [{ id: "SRQ-WIN-001", textHash: "hash-win-123" }] }) + '\\n');\n`,
    )
    writeFileSync(join(binDir, "reqcoon.cmd"), `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-reqcoon.js" %*\r\n`)

    const winPath = `${binDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32`
    setTempEnv("PATH", winPath)
    setTempEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD")

    const syncRes = readRequirementTextHashes(root, ["SRQ-WIN-001"])
    assert.equal(syncRes?.get("SRQ-WIN-001"), "hash-win-123")

    clearRequirementHashCache()
    const asyncRes = await readRequirementTextHashesAsync(root, ["SRQ-WIN-001"], {
      ...process.env,
      PATH: winPath,
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    })
    assert.equal(asyncRes?.get("SRQ-WIN-001"), "hash-win-123")
  })

  it("discovers CLI models via agy.cmd in defaultDiscoverCliModels", async () => {
    const root = makeTempDir()
    const binDir = join(root, "dir with spaces")
    mkdirSync(binDir, { recursive: true })

    writeFileSync(join(binDir, "agy"), "#!/bin/sh\nexit 99\n")
    writeFileSync(
      join(binDir, "fake-agy.js"),
      `process.stdout.write("gemini-3-pro\\tGemini 3 Pro\\n");\n`,
    )
    writeFileSync(join(binDir, "agy.cmd"), `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-agy.js" %*\r\n`)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32`,
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    }

    const fromBare = await defaultDiscoverCliModels("antigravity", "agy", env)
    assert.equal(fromBare[0]?.id, "gemini-3-pro")

    const fromDirect = await defaultDiscoverCliModels("antigravity", join(binDir, "agy.cmd"), env)
    assert.equal(fromDirect[0]?.id, "gemini-3-pro")
  })

  it("resolves and runs reqflect.cmd on Windows PATH", async () => {
    const root = makeTempDir()
    const binDir = join(root, "dir with spaces")
    mkdirSync(binDir, { recursive: true })
    const logFile = join(root, "reqflect-args.json")

    writeFileSync(join(binDir, "reqflect"), "#!/bin/sh\nexit 99\n")
    writeFileSync(
      join(binDir, "fake-reqflect.js"),
      `require('node:fs').writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    )
    writeFileSync(
      join(binDir, "reqflect.cmd"),
      `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-reqflect.js" %*\r\n`,
    )

    setTempEnv("PATH", `${binDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32`)
    setTempEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD")
    setTempEnv("RATTORNEY_REQFLECT_BIN", "reqflect")

    assert.equal(resolveReqflectBinary("reqflect"), join(binDir, "reqflect.cmd"))
    const code = await runReqflectCommand(["feedback", "SRQ-RAT-014", "--kind", "requirement"], {
      runCommand: async () => 0,
    })
    assert.equal(code, 0)
    const logged = JSON.parse(readFileSync(logFile, "utf8")) as string[]
    assert.deepEqual(logged.slice(0, 4), ["feedback", "SRQ-RAT-014", "--kind", "requirement"])
  })

  it("executes ledger commands via a .cmd shim in land-ledger-bin", () => {
    const root = makeTempDir()
    const binDir = join(root, "dir with spaces")
    mkdirSync(binDir, { recursive: true })

    writeFileSync(join(binDir, "ledger-tool"), "#!/bin/sh\nexit 99\n")
    writeFileSync(
      join(binDir, "fake-ledger.js"),
      [
        "const args = process.argv.slice(2);",
        "if (args[1] === 'ledger-entry') process.stdout.write('request req_1\\nsession ses_1\\n');",
        "process.exit(0);",
      ].join("\n"),
    )
    writeFileSync(
      join(binDir, "ledger-tool.cmd"),
      `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-ledger.js" %*\r\n`,
    )

    setTempEnv("PATH", `${binDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32`)
    setTempEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD")

    assert.deepEqual(checkLedgerViaBin("ledger-tool", root, "deadbeef"), [])
    assert.deepEqual(findLedgerViaBin(join(binDir, "ledger-tool.cmd"), root, "deadbeef"), {
      requestId: "req_1",
      sessionId: "ses_1",
    })
  })

  it("runs .cmd shims safely inside NODE_EXEC_KEEP_OPEN_SCRIPT without EINVAL or shell injection", () => {
    const root = makeTempDir()
    const binDir = join(root, "dir with spaces (1)")
    mkdirSync(binDir, { recursive: true })
    const outFile = join(root, "ide-args.json")

    writeFileSync(
      join(binDir, "fake-ide.js"),
      `require('node:fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    )
    const cmdPath = join(binDir, "claude.cmd")
    writeFileSync(cmdPath, `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-ide.js" %*\r\n`)

    const hostilePrompt = 'Fix & echo PWNED "quoted" %OS%'
    const run = spawnSync(
      process.execPath,
      ["-e", NODE_EXEC_KEEP_OPEN_SCRIPT, "--", cmdPath, hostilePrompt],
      { input: "\n", encoding: "utf8" },
    )
    assert.equal(run.status, 0)
    assert.match(run.stdout, /exited with status 0\. Press Enter to close\./)
    assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), [hostilePrompt])
  })
})
