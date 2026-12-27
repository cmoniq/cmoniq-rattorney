import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { runCli } from "../src/cli/main.js"
import { rewriteCopiedPaths } from "./git-worktree-template.js"

/**
 * The fixture of the tests of the realignment of the primary checkout.
 *
 * A repository with a remote, the primary checkout on the base branch and another clone that
 * pushes the same work under another sha - the split main that a rebase leaves behind.
 */

/** A repository with a remote, the primary checkout on the base branch and another clone. */
export interface Fixture {
  readonly root: string
  readonly repo: string
  readonly other: string
  readonly remote: string
}

/** Build a scratch repository with a remote. */
export function makeFixture(t: { after: (fn: () => void) => void }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-primary-realign-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = gitEnvironment()
  const remote = join(root, "remote.git")
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env })
  const repo = join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })

  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", "realign@test"])
  git(["config", "user.name", "Realign Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", remote])
  writeFileSync(join(repo, "base.txt"), "the base\n")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "the first commit"])
  git(["push", "-q", "-u", "origin", "main"])
  return { root, repo, other: join(root, "other"), remote }
}

/**
 * Reusable template builder for primary-realign tests: builds the remote + primary + equivalent
 * upstream commit once, then clones the directory per test with a single `git remote set-url`.
 */
export function makeEquivalentTemplate(): {
  readonly clone: (t: { after: (fn: () => void) => void }) => Fixture
  readonly localSha: string
  readonly cleanup: () => void
} {
  const noop = { after: () => {} }
  const template = makeFixture(noop)
  const localSha = commitLocalWork(template)
  pushEquivalentCommit(template)
  return {
    localSha,
    clone(t) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-primary-realign-")))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      cpSync(template.root, root, { recursive: true })
      const repo = join(root, "repo")
      const other = join(root, "other")
      const remote = join(root, "remote.git")
      rewriteCopiedPaths(join(repo, ".git", "config"), template.root, root)
      rewriteCopiedPaths(join(other, ".git", "config"), template.root, root)
      return { root, repo, other, remote }
    },
    cleanup() {
      rmSync(template.root, { recursive: true, force: true })
    },
  }
}

/** The content of the commit that the split main carries. */
export const LOCAL_WORK = "the local work\n"

/** Commit the local work in the primary checkout; the commit stands on the local base branch. */
export function commitLocalWork(fixture: Fixture): string {
  const env = gitEnvironment()
  writeFileSync(join(fixture.repo, "local.txt"), LOCAL_WORK)
  execFileSync("git", ["add", "local.txt"], { cwd: fixture.repo, env })
  execFileSync("git", ["commit", "-q", "-m", "the local commit"], { cwd: fixture.repo, env })
  return shaOf(fixture.repo, "main")
}

/**
 * Push the same work from another clone.
 *
 * The commit of the remote holds the same change under another sha: git proves the
 * equivalence of the two with the patch of the commit.
 */
export function pushEquivalentCommit(fixture: Fixture): void {
  const env = gitEnvironment()
  execFileSync("git", ["clone", "-q", fixture.remote, fixture.other], { env })
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: fixture.other, env, encoding: "utf8" })
  git(["config", "user.email", "other@test"])
  git(["config", "user.name", "Other Test"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(fixture.other, "local.txt"), LOCAL_WORK)
  git(["add", "local.txt"])
  git(["commit", "-q", "-m", "the upstream work"])
  git(["push", "-q", "origin", "main"])
}

/**
 * Push a file from the other clone, so that the remote base branch moves on.
 *
 * The clone is the one of pushEquivalentCommit; the file lands in the branch the remote
 * holds.
 */
export function pushFile(fixture: Fixture, name: string, content: string): void {
  const env = gitEnvironment()
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: fixture.other, env, encoding: "utf8" })
  writeFileSync(join(fixture.other, name), content)
  git(["add", name])
  git(["commit", "-q", "-m", `the upstream ${name}`])
  git(["push", "-q", "origin", "main"])
}

/** The commit a ref stands at. */
export function shaOf(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", ref], {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
}

/** The refs of a namespace of a repository. */
export function refsOf(cwd: string, namespace: string): string[] {
  const output = execFileSync("git", ["for-each-ref", "--format=%(refname) %(objectname)", namespace], {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
  }).trim()
  return output === "" ? [] : output.split("\n")
}

/** Run the command line in the primary checkout of a fixture and keep what it printed. */
export async function realign(
  fixture: Fixture,
  args: string[],
): Promise<{ code: number; output: string; errors: string }> {
  const out: string[] = []
  const err: string[] = []
  const originalOut = process.stdout.write.bind(process.stdout)
  const originalErr = process.stderr.write.bind(process.stderr)
  const collect = (target: string[]): ((chunk: string | Uint8Array) => boolean) => {
    return (chunk: string | Uint8Array): boolean => {
      target.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      return true
    }
  }
  process.stdout.write = collect(out) as typeof process.stdout.write
  process.stderr.write = collect(err) as typeof process.stderr.write
  const before = process.cwd()
  process.chdir(fixture.repo)
  try {
    const code = await runCli(args)
    return { code, output: out.join(""), errors: err.join("") }
  } finally {
    process.chdir(before)
    process.stdout.write = originalOut
    process.stderr.write = originalErr
  }
}
