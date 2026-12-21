import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { MemoryStore } from "../src/store/memory.js"
import { runCliCapture } from "./work-cli-helpers.js"

/**
 * The fixtures of the tests of the pipeline of the landed commit.
 *
 * They live in their own module so that every test file of the pipeline shares one way of
 * building a repository, one way of writing the configuration of the pipeline and one way
 * of running the command line.
 */

/** A repository with a remote and a linked worktree that carries a commit. */
export interface Fixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
}

/** Build a scratch repository with a remote and a linked worktree. */
export function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-pipeline-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", remote], { env })
  const repo = join(root, "repo")
  const worktree = join(root, "wt")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "land@test"])
  git(["config", "user.name", "Land Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "README.md"), "base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])

  git(["worktree", "add", "-q", "-b", "feature/x", worktree])
  writeFileSync(join(worktree, "feature.txt"), "the work\n")
  git(["add", "-A"], worktree)
  git(["commit", "-q", "-m", "the work"], worktree)
  return { root, repo, worktree }
}

/** The commits of the branch of the worktree, oldest first. */
export function commitsOf(fixture: Fixture): string[] {
  return execFileSync("git", ["rev-list", "--reverse", "main..feature/x"], {
    cwd: fixture.worktree,
    env: gitEnvironment(),
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

/** Write the configuration of the pipeline into the worktree and commit it. */
export function writePipelineConfig(fixture: Fixture, config: unknown): void {
  mkdirSync(join(fixture.worktree, ".rattorney"), { recursive: true })
  writeFileSync(
    join(fixture.worktree, ".rattorney", "pipeline.json"),
    `${JSON.stringify(config, null, 2)}\n`,
  )
  const env = gitEnvironment()
  execFileSync("git", ["add", "-A"], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", "the pipeline of the repository"], {
    cwd: fixture.worktree,
    env,
  })
}

/**
 * Run the command line in the worktree of a fixture, with the feature of the pipeline on.
 *
 * The feature lives in the configuration of the user, so the run gets its own configuration
 * folder with the toggle on.
 */
export async function land(
  t: { after: (fn: () => void) => void },
  fixture: Fixture,
  store: MemoryStore,
  argv: readonly string[] = ["land"],
): Promise<{ code: number; out: string }> {
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-pipeline-config-")))
  t.after(() => rmSync(configDir, { recursive: true, force: true }))
  writeFileSync(
    join(configDir, "config.json"),
    `${JSON.stringify({ schema_version: 1, features: { pipelineWait: true } }, null, 2)}\n`,
  )
  const before = process.env["RATTORNEY_CONFIG_DIR"]
  process.env["RATTORNEY_CONFIG_DIR"] = configDir
  const cwd = process.cwd()
  process.chdir(fixture.worktree)
  try {
    const result = await runCliCapture([...argv], store)
    return { code: result.code, out: result.out }
  } finally {
    process.chdir(cwd)
    if (before === undefined) delete process.env["RATTORNEY_CONFIG_DIR"]
    else process.env["RATTORNEY_CONFIG_DIR"] = before
  }
}

/** A forge that answers the status of a commit. */
export async function forgeFixture(
  answer: { status: number; body: string },
): Promise<{ url: string; close: () => Promise<void>; asked: string[] }> {
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(request.url ?? "")
    response.writeHead(answer.status, { "content-type": "application/json" })
    response.end(answer.body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    asked,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
