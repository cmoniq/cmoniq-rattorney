import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"

/** A scratch repository with a bare remote, primary checkout, and linked feature worktree. */
export interface WorktreeFixture {
  readonly root: string
  readonly repo: string
  readonly worktree: string
  readonly remote: string
}

/** Rewrite absolute template root paths inside copied git config and worktree pointer files. */
export function rewriteCopiedPaths(filePath: string, fromRoot: string, toRoot: string): void {
  if (!existsSync(filePath)) return
  const before = readFileSync(filePath, "utf8")
  const afterText = before.replaceAll(fromRoot, toRoot)
  if (afterText !== before) writeFileSync(filePath, afterText, "utf8")
}

/**
 * Builds a reusable template repository (`remote.git`, `repo`, and linked `wt` on `feature/x`)
 * once per test file and copies it per test with zero git spawns.
 */
export function createWorktreeTemplate(
  prefix: string,
  build: (fixture: WorktreeFixture) => void,
): {
  readonly clone: (t?: { after: (fn: () => void) => void }, chmodOnCleanup?: boolean) => WorktreeFixture
} {
  let template: WorktreeFixture | undefined
  const tracked: Array<{ root: string; chmodOnCleanup: boolean }> = []

  const cleanupDir = (root: string, chmodOnCleanup: boolean): void => {
    if (chmodOnCleanup) {
      try {
        execFileSync("chmod", ["-R", "u+w", root])
      } catch {
        // ignore if already removed
      }
    }
    rmSync(root, { recursive: true, force: true })
  }

  process.once("exit", () => {
    for (const entry of tracked) cleanupDir(entry.root, entry.chmodOnCleanup)
    if (template !== undefined) rmSync(template.root, { recursive: true, force: true })
  })

  const ensureTemplate = (): WorktreeFixture => {
    if (template !== undefined) return template
    const root = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}tpl-`)))
    const fixture: WorktreeFixture = {
      root,
      remote: join(root, "remote.git"),
      repo: join(root, "repo"),
      worktree: join(root, "wt"),
    }
    build(fixture)
    template = fixture
    return template
  }

  return {
    clone(t, chmodOnCleanup = false) {
      const tpl = ensureTemplate()
      const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
      cpSync(tpl.root, root, { recursive: true })
      const repo = join(root, "repo")
      const worktree = join(root, "wt")
      const remote = join(root, "remote.git")
      rewriteCopiedPaths(join(repo, ".git", "config"), tpl.root, root)
      rewriteCopiedPaths(join(worktree, ".git"), tpl.root, root)
      rewriteCopiedPaths(join(repo, ".git", "worktrees", "wt", "gitdir"), tpl.root, root)
      if (t) {
        t.after(() => cleanupDir(root, chmodOnCleanup))
      } else {
        tracked.push({ root, chmodOnCleanup })
      }
      return { root, repo, worktree, remote }
    },
  }
}

/** Standard bare remote + primary checkout (`main`) + linked `wt` (`feature/x`) builder. */
export function initStandardWorktreeFixture(
  fixture: WorktreeFixture,
  options: {
    readonly email?: string
    readonly name?: string
    readonly extraFilesInMain?: Readonly<Record<string, string>>
    readonly extraFilesInWorktree?: Readonly<Record<string, string>>
    readonly commitWorktree?: boolean
  } = {},
): void {
  const {
    email = "land@test",
    name = "Land Test",
    extraFilesInMain,
    extraFilesInWorktree = { "feature.txt": "the work\n" },
    commitWorktree = true,
  } = options
  const env: NodeJS.ProcessEnv = {
    ...gitEnvironment(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  }
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", fixture.remote], { env })
  mkdirSync(fixture.repo, { recursive: true })
  const git = (args: string[], cwd = fixture.repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "-b", "main"])
  git(["config", "user.email", email])
  git(["config", "user.name", name])
  git(["config", "core.hooksPath", "/dev/null"])
  git(["remote", "add", "origin", fixture.remote])
  writeFileSync(join(fixture.repo, "README.md"), "base\n")
  if (extraFilesInMain) {
    for (const [rel, content] of Object.entries(extraFilesInMain)) {
      const abs = join(fixture.repo, rel)
      mkdirSync(join(abs, ".."), { recursive: true })
      writeFileSync(abs, content, "utf8")
    }
  }
  git(["add", "-A"])
  git(["commit", "-q", "-m", "init"])
  git(["push", "-q", "-u", "origin", "main"])
  git(["worktree", "add", "-q", "-b", "feature/x", fixture.worktree])
  if (commitWorktree) {
    for (const [rel, content] of Object.entries(extraFilesInWorktree)) {
      const abs = join(fixture.worktree, rel)
      mkdirSync(join(abs, ".."), { recursive: true })
      writeFileSync(abs, content, "utf8")
    }
    git(["add", "-A"], fixture.worktree)
    git(["commit", "-q", "-m", "the work"], fixture.worktree)
  }
}
