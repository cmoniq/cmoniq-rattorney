import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { MemoryStore } from "../src/index.js"
import { RATTORNEY_LEVELS } from "../src/cli/level-tree.js"
import type { LevelNode } from "../src/cli/levels.js"
import { runCliCapture } from "./work-cli-helpers.js"

/**
 * The levels of the command line of rattorney.
 *
 * A level is a word of the path of the command line: the tool itself, a command, a
 * subcommand. Every level prints its own usage when it is asked for it, and a word it does
 * not know is refused by its name.
 *
 * The levels are walked in the tree of the tool, so that a level that the tool grows is
 * covered by this suite without a word here.
 */

/** One level of the tree, with the words that lead to it. */
interface Level {
  /** The words that lead to the level. */
  readonly path: readonly string[]
  /** The level itself. */
  readonly node: LevelNode
}

/** Every level of the tree, with the words that lead to it. */
function levelsOf(node: LevelNode, path: readonly string[] = []): Level[] {
  return [
    { path, node },
    ...node.children.flatMap((child) => levelsOf(child, [...path, child.name])),
  ]
}

/** The command line of the tool that reaches a level. */
function commandLine(level: Level): string {
  return ["rattorney", ...level.path].join(" ")
}

test("TST-HRN-093: every level of the command line prints its own usage and does nothing else", async () => {
  const levels = levelsOf(RATTORNEY_LEVELS)
  assert.ok(levels.length > 50, "the tree of the tool holds its levels")

  for (const level of levels) {
    for (const option of ["--help", "-h"]) {
      const answer = await runCliCapture([...level.path, option], new MemoryStore())

      assert.equal(answer.code, 0, `\`${commandLine(level)} ${option}\` fails`)
      assert.equal(answer.err, "", `\`${commandLine(level)} ${option}\` writes a note`)
      assert.ok(
        answer.out.includes(commandLine(level)),
        `\`${commandLine(level)} ${option}\` does not print the usage of its level`,
      )
    }
  }
})

test("TST-HRN-094: a command the level does not know is refused by its name", async () => {
  const store = new MemoryStore()
  const unknownCommand = await runCliCapture(["bogus"], store)

  assert.equal(unknownCommand.code, 2)
  assert.equal(unknownCommand.out, "")
  assert.ok(unknownCommand.err.includes("unknown command: bogus"))
  assert.ok(unknownCommand.err.includes("at the level: rattorney"))
  assert.ok(unknownCommand.err.includes("commands of this level:"))
  for (const command of ["request", "task", "commit", "help"]) {
    assert.ok(unknownCommand.err.includes(command), `the refusal does not name ${command}`)
  }
})

test("TST-HRN-094: a subcommand the level does not know is refused by its name", async () => {
  const store = new MemoryStore()
  const unknownSubcommand = await runCliCapture(["task", "bogus"], store)

  assert.equal(unknownSubcommand.code, 2)
  assert.equal(unknownSubcommand.out, "")
  assert.ok(unknownSubcommand.err.includes("unknown command: bogus"))
  assert.ok(unknownSubcommand.err.includes("at the level: rattorney task"))
  assert.ok(unknownSubcommand.err.includes("commands of this level:"))
  for (const command of ["create", "list", "show", "export"]) {
    assert.ok(unknownSubcommand.err.includes(command), `the refusal does not name ${command}`)
  }
})

test("TST-HRN-094: a flag the level does not know is refused by its name", async () => {
  const store = new MemoryStore()
  const unknownFlag = await runCliCapture(["task", "list", "--bogus"], store)

  assert.equal(unknownFlag.code, 2)
  assert.equal(unknownFlag.out, "")
  assert.ok(unknownFlag.err.includes("unknown flag: --bogus"))
  assert.ok(unknownFlag.err.includes("at the level: rattorney task list"))
  assert.ok(unknownFlag.err.includes("flags of this level:"))
  assert.ok(unknownFlag.err.includes("--project"))

  const unknownRootFlag = await runCliCapture(["--bogus"], store)

  assert.equal(unknownRootFlag.code, 2)
  assert.ok(unknownRootFlag.err.includes("unknown flag: --bogus"))
  assert.ok(unknownRootFlag.err.includes("at the level: rattorney"))
  assert.ok(unknownRootFlag.err.includes("flags of this level:"))
})

test("TST-HRN-094: the pilot of reqflect refuses the words it does not know too", async () => {
  const store = new MemoryStore()
  const unknownCommand = await runCliCapture(["reqflect", "bogus"], store)

  assert.equal(unknownCommand.code, 2)
  assert.ok(unknownCommand.err.includes("unknown command: bogus"))
  assert.ok(unknownCommand.err.includes("at the level: rattorney reqflect"))
})

test("rattorney request reading --help prints concrete four-ears JSON and chat examples", async () => {
  const answer = await runCliCapture(["request", "reading", "--help"], new MemoryStore())
  assert.equal(answer.code, 0)
  assert.equal(answer.err, "")
  assert.match(answer.out, /Examples:/)
  assert.match(answer.out, /--json '/)
  assert.match(answer.out, /"self-disclosure"/)
  assert.match(answer.out, /"requested-action"/)
  assert.match(answer.out, /"expected-result"/)
  assert.match(answer.out, /"higher-goal"/)
  assert.match(answer.out, /--chat "no task - read-only"/)
})

test("rattorney --version, -v, and help report the version from package.json", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  const store = new MemoryStore()

  for (const flag of ["--version", "-v"]) {
    const answer = await runCliCapture([flag], store)
    assert.equal(answer.code, 0)
    assert.equal(answer.err, "")
    assert.equal(answer.out.trim(), pkg.version)
  }

  const help = await runCliCapture(["help"], store)
  assert.equal(help.code, 0)
  assert.equal(help.err, "")
  assert.ok(help.out.startsWith(`rattorney ${pkg.version} `))
})

test("rattorney CLI runs when invoked through a renamed symlink", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), "rattorney-symlink-"))
  const link = join(dir, "custom-rat-alias")
  try {
    symlinkSync(cli, link)
    const result = spawnSync(process.execPath, [link, "--version"], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), pkg.version)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
