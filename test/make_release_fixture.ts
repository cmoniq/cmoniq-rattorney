import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { SqliteStore } from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"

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

/** Run the command line in-process against the SQLite store in the workspace of the test. */
export async function runReleaseCli(
  fixture: { workspace: string; store: string },
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
  const prevCwd = process.cwd()
  const prevSession = process.env["RATTORNEY_SESSION_ID"]
  process.env["RATTORNEY_SESSION_ID"] = "ses_release_e2e"
  const store = new SqliteStore({ path: fixture.store })
  process.chdir(fixture.workspace)
  try {
    const result = await runCliCapture(args, store)
    return { status: result.code, stdout: result.out, stderr: result.err }
  } finally {
    process.chdir(prevCwd)
    store.close()
    if (prevSession === undefined) delete process.env["RATTORNEY_SESSION_ID"]
    else process.env["RATTORNEY_SESSION_ID"] = prevSession
  }
}
