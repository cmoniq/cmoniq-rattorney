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
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      if (chmodOnCleanup) {
        try {
          execFileSync("chmod", ["-R", "u+w", root])
        } catch {
          // ignore if already removed
        }
        rmSync(root, { recursive: true, force: true })
      }
    }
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
  execFileSync("git", ["init", "-q", "--bare", "--template=", "-b", "main", fixture.remote], { env })
  mkdirSync(fixture.repo, { recursive: true })
  const git = (args: string[], cwd = fixture.repo): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" })
  git(["init", "-q", "--template=", "-b", "main"])
  mkdirSync(join(fixture.repo, ".git", "info"), { recursive: true })
  writeFileSync(join(fixture.repo, ".git", "info", "exclude"), "", "utf8")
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

/** Configuration for a cached single-commit scratch repository template. */
export interface ScratchRepoOptions {
  readonly userName?: string
  readonly userEmail?: string
  readonly readmeContent?: string
  readonly commitMessage?: string
  readonly extraFiles?: Readonly<Record<string, string>>
}

const scratchRepoTemplates = new Map<string, string>()
let scratchExitRegistered = false

function ensureScratchRepoTemplate(options: ScratchRepoOptions): string {
  const userName = options.userName ?? "Test User"
  const userEmail = options.userEmail ?? "test@localhost"
  const readmeContent = options.readmeContent ?? "# initial\n"
  const commitMessage = options.commitMessage ?? "initial"
  const extraEntries = Object.entries(options.extraFiles ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const key = JSON.stringify([userName, userEmail, readmeContent, commitMessage, extraEntries])
  const existing = scratchRepoTemplates.get(key)
  if (existing !== undefined && existsSync(existing)) return existing

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-scratch-tpl-")))
  const env = gitEnvironment()
  execFileSync("git", ["init", "-q", "--template=", "-b", "main", dir], { env })
  mkdirSync(join(dir, ".git", "info"), { recursive: true })
  writeFileSync(join(dir, ".git", "info", "exclude"), "", "utf8")
  execFileSync("git", ["-C", dir, "config", "user.name", userName], { env })
  execFileSync("git", ["-C", dir, "config", "user.email", userEmail], { env })
  execFileSync("git", ["-C", dir, "config", "core.hooksPath", "/dev/null"], { env })
  writeFileSync(join(dir, "README.md"), readmeContent, "utf8")
  for (const [rel, content] of extraEntries) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, content, "utf8")
  }
  execFileSync("git", ["-C", dir, "add", "-A"], { env })
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", commitMessage], { env })

  scratchRepoTemplates.set(key, dir)
  if (!scratchExitRegistered) {
    scratchExitRegistered = true
    process.once("exit", () => {
      for (const tplDir of scratchRepoTemplates.values()) {
        rmSync(tplDir, { recursive: true, force: true })
      }
      scratchRepoTemplates.clear()
    })
  }
  return dir
}

/**
 * Copy a cached single-commit `main` scratch repository into `destDir` with zero `git` forks
 * per test (hooks disabled via `core.hooksPath=/dev/null`).
 */
export function cloneScratchRepo(destDir: string, options: ScratchRepoOptions = {}): string {
  const tpl = ensureScratchRepoTemplate(options)
  mkdirSync(destDir, { recursive: true })
  cpSync(tpl, destDir, { recursive: true })
  return realpathSync(destDir)
}
