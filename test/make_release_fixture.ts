import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gitEnvironment } from "../src/core/git-environment.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, "../..")
const CLI_JS = join(PKG_ROOT, "dist", "src", "cli", "main.js")

/**
 * The fixture of the release status: a workspace with a project of its own and a checkout of
 * git, and the command that answers with the status of the releases.
 */

/** The answer of the command of a repository that names a tool that waits for a release. */
export const ANSWER = {
  tools: [
    {
      tool: "demo-tool",
      summary: "an unreleased FEAT commit",
      task: {
        title: "release demo-tool",
        body: "the body of the release task",
        check: "the tool demo-tool is released",
      },
    },
  ],
}

/** A workspace with one project of its own: a manifest of reqcoon and a checkout of git. */
export function makeReleaseWorkspace(): { workspace: string; demo: string; store: string } {
  const base = mkdtempSync(join(tmpdir(), "rattorney-release-"))
  const workspace = join(base, "workspace")
  const demo = join(workspace, "demo")
  const store = join(base, "store.sqlite")
  mkdirSync(join(workspace, ".reqcoon", "projects"), { recursive: true })
  mkdirSync(join(workspace, ".rattorney"), { recursive: true })
  mkdirSync(demo, { recursive: true })
  writeFileSync(
    join(workspace, ".reqcoon", "projects", "demo.json"),
    JSON.stringify({ system: { id: "demo", prefix: "DEM", name: "demo", root: "../../demo" } }, null, 2),
    "utf8",
  )
  const env = gitEnvironment()
  execFileSync("git", ["init", "-b", "main"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "E2E Tester"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "e2e@localhost"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: demo, env, stdio: "ignore" })
  writeFileSync(join(demo, "README.md"), "# demo\n", "utf8")
  execFileSync("git", ["add", "README.md"], { cwd: demo, env, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "the first change of the demo"], { cwd: demo, env, stdio: "ignore" })
  return { workspace, demo, store }
}

/** Name the command of the release status of the workspace. */
export function nameStatusCommand(workspace: string, answer: unknown = ANSWER): void {
  writeFileSync(
    join(workspace, "release-status.mjs"),
    `process.stdout.write(${JSON.stringify(JSON.stringify(answer))})\n`,
    "utf8",
  )
  writeFileSync(
    join(workspace, ".rattorney", "release.json"),
    JSON.stringify(
      { project: "demo", status: { kind: "command", command: "node release-status.mjs" } },
      null,
      2,
    ),
    "utf8",
  )
}

/** Run the built command line in the workspace of the test. */
export function runReleaseCli(
  fixture: { workspace: string; store: string },
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_JS, ...args], {
    cwd: fixture.workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      RATTORNEY_STORE_BACKEND: "local",
      RATTORNEY_SQLITE_PATH: fixture.store,
      RATTORNEY_SESSION_ID: "ses_release_e2e",
    },
  })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}
