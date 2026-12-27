import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runCli } from "../src/cli/main.js"
import { gitEnvironment } from "../src/core/git-environment.js"
import type { LandOptions } from "../src/land/land-options.js"
import { CachedRemoteStore } from "../src/store/cached-remote.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import { captureStreams } from "./cli-capture.js"
import { createWorktreeTemplate, initStandardWorktreeFixture } from "./git-worktree-template.js"

/**
 * The fixture of the landing tests that prove that every open end of a landing names the
 * command that resolves it (SRQ-RAT-168).
 */

/** The commands that resolve an open end of a landing. */
const RESOLVING_COMMANDS = [
  "rattorney land",
  "rattorney sync",
  "rattorney primary realign",
  "rattorney commit attest",
  "rattorney task verify",
  "rattorney task close",
  "git commit",
  "git stash",
  "git fetch",
  "git rebase",
  "git push",
  "git worktree",
]

/** Assert that a message of the landing names the command that resolves it. */
export function assertNamesCommand(message: string): void {
  assert.ok(
    RESOLVING_COMMANDS.some((command) => message.includes(command)),
    `the message names no command:\n${message}`,
  )
}

/** A repository with a remote, a primary checkout and a linked worktree. */
export interface Fixture {
  readonly root: string
  readonly repo: string
  readonly remote: string
  readonly worktree: string
}

const WAY_OUT_TEMPLATE = createWorktreeTemplate("rattorney-land-", (fixture) =>
  initStandardWorktreeFixture(fixture, { email: "t@localhost", name: "t", commitWorktree: false }),
)

/** Build the fixture: a bare remote, a primary checkout and a linked worktree. */
export function makeFixture(): Fixture {
  return WAY_OUT_TEMPLATE.clone()
}

/** The environment of a git command in a fixture. */
export function fixtureEnv(): NodeJS.ProcessEnv {
  return { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }
}

/** Commit a file in the worktree of the fixture, so that the branch carries work. */
export function commitInWorktree(fixture: Fixture, name: string): void {
  const env = fixtureEnv()
  writeFileSync(join(fixture.worktree, name), `${name}\n`)
  execFileSync("git", ["add", "."], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-m", `work ${name}`], { cwd: fixture.worktree, env })
}

/** Remove the fixture and the temporary directory it lives in. */
export function removeFixture(fixture: Fixture): void {
  try {
    rmSync(fixture.root, { recursive: true, force: true })
  } catch {
    execFileSync("chmod", ["-R", "u+w", fixture.root])
    rmSync(fixture.root, { recursive: true, force: true })
  }
}

/** The options of a landing of the worktree of the fixture. */
export function optionsOf(fixture: Fixture, overrides: Partial<LandOptions> = {}): LandOptions {
  return {
    repoRoot: fixture.worktree,
    worktreePath: fixture.worktree,
    branch: "feature/x",
    base: "main",
    remote: "origin",
    isPrimaryCheckout: false,
    skipFfBase: false,
    dryRun: false,
    keepWorktree: false,
    stamp: "2026-12-14T00-00-00Z",
    commitGateEnabled: false,
    commitFormatEnabled: false,
    documentationWarningEnabled: false,
    checkCommitFormat: async () => [],
    checkLedger: async () => [],
    ...overrides,
  }
}

/** Run the command line in the worktree of the fixture and capture what it writes. */
export async function landCli(
  fixture: Fixture,
  argv: readonly string[],
  store: MemoryStore | CachedRemoteStore = new MemoryStore(),
): Promise<{ code: number; stdout: string; stderr: string }> {
  const before = process.cwd()
  const capture = captureStreams()
  process.chdir(fixture.worktree)
  try {
    const code = await runCli([...argv], store)
    return { code, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") }
  } finally {
    process.chdir(before)
    capture.restore()
  }
}
