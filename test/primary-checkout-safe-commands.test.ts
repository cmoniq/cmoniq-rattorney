import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { targetsPrimaryCheckout } from "../src/core/checkout-guard.js"
import { commandWrites } from "../src/core/write-detect-commands.js"
import { extractWrittenPaths } from "../src/core/write-detect.js"
import { readWorktreeConfig } from "../src/worktree/worktree-config.js"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("SRQ-RAT-075: destination path resolution and safe_commands exemptions", () => {
  const primaryRoot = "/tmp/fake-primary-repo"
  const worktreeDir = "/tmp/fake-worktree-repo"

  it("resolves $HOME and ~ on destination paths without misclassifying ln/cp sources as writes", () => {
    const home = process.env["HOME"] ?? homedir()
    const lnCmd = `ln -sf ${primaryRoot}/08_devOps_projects/wotter/config/workstation.json "$HOME/.config/wotter/config.json"`
    assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: lnCmd }, worktreeDir), [
      `${home}/.config/wotter/config.json`,
    ])
    assert.equal(
      targetsPrimaryCheckout({
        tool: "run_command",
        input: { CommandLine: lnCmd },
        cwd: worktreeDir,
        primaryRoot,
        linkDirs: [],
        rawWrittenPaths: extractWrittenPaths("run_command", { CommandLine: lnCmd }, worktreeDir),
      }),
      false,
    )

    const cpTilde = `cp ${primaryRoot}/README.md ~/.local/share/readme-copy.md`
    assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: cpTilde }, worktreeDir), [
      `${home}/.local/share/readme-copy.md`,
    ])

    // Unresolved destination variable must NOT fall back to the read-only source path!
    const unknownDest = `ln -sf ${primaryRoot}/foo "$UNSET_TARGET_DIR/bar"`
    assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: unknownDest }, worktreeDir), [])
  })

  it("exempts configured safe_commands in the primary checkout while blocking redirects, substitutions, and chained writes", () => {
    const check = (command: string, safeCommands: readonly string[] = ["wotter"]) =>
      targetsPrimaryCheckout({
        tool: "run_command",
        input: { CommandLine: command },
        cwd: primaryRoot,
        primaryRoot,
        linkDirs: [],
        safeCommands,
        rawWrittenPaths: extractWrittenPaths("run_command", { CommandLine: command }, primaryRoot),
      })

    assert.equal(check("wotter status"), false)
    assert.equal(check("wotter update pkg-wotter"), false)
    assert.equal(check("/home/dev/.local/bin/wotter update"), false)
    assert.equal(check("wotter update", []), true)
    assert.equal(check("npm run build"), true)
    assert.equal(check(`wotter update > ${primaryRoot}/out.txt`), true)
    assert.equal(check(`wotter update $(touch ${primaryRoot}/x)`), true)
    assert.equal(check(`wotter update && rm -f ${primaryRoot}/README.md`), true)
  })

  it("parses safe_commands from .rattorney/worktree.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "rattorney-wt-cfg-"))
    tempDirs.push(dir)
    mkdirSync(join(dir, ".rattorney"), { recursive: true })
    writeFileSync(
      join(dir, ".rattorney", "worktree.json"),
      JSON.stringify({ link_dirs: ["shared"], safe_commands: ["wotter"] }),
    )
    const cfg = readWorktreeConfig(dir)
    assert.deepEqual(cfg.linkDirs, ["shared"])
    assert.deepEqual(cfg.safeCommands, ["wotter"])
  })

  it("classifies wotter status, check, and help as read-only while treating update, serve, and unknown forms as writes", () => {
    assert.equal(commandWrites("wotter status"), false)
    assert.equal(commandWrites("wotter status --versions --json"), false)
    assert.equal(commandWrites("wotter --config /tmp/wotter.json status"), false)
    assert.equal(commandWrites("wotter check --config config/workstation.json"), false)
    assert.equal(commandWrites("wotter help"), false)
    assert.equal(commandWrites("wotter --help"), false)
    assert.equal(commandWrites("wotter update"), true)
    assert.equal(commandWrites("wotter update pkg-wotter"), true)
    assert.equal(commandWrites("wotter serve"), true)
    assert.equal(commandWrites("wotter"), true)
    assert.equal(commandWrites("wotter bogus"), true)
  })
})
