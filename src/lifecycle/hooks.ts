/**
 * The hooks of rattorney in a repository (SRQ-RAT-172, SRQ-RAT-173).
 *
 * rattorney installs its hooks by pointing `core.hooksPath` at the folder of hooks that the
 * package ships. The doctor reads that path to know whether the commit-msg hook runs in the
 * repository, and the uninstall takes the path away again - and only the path that names the
 * hooks of rattorney, so that the hooks of another tool stay where they are.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { gitEnvironment } from "../core/git-environment.js"
import { packageHooksDir } from "../hooks/package-hooks.js"

/** The marker of a hook file that rattorney wrote. */
const RATTORNEY_HOOK_MARKER = "rattorney hook"

/** What the doctor knows about the commit-msg hook of a repository. */
export interface CommitMsgHookState {
  /** Whether the commit-msg hook runs in the repository. */
  readonly installed: boolean
  /** The folder the hook was looked for in. */
  readonly where: string
  /** What the doctor saw, in words. */
  readonly detail: string
}

/** The value of a key of the git configuration, or nothing when the key is not set. */
function gitConfig(repo: string, key: string, scope: "--local" | "--global"): string | undefined {
  try {
    const out = execFileSync("git", ["config", scope, "--get", key], {
      cwd: repo,
      env: gitEnvironment(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const value = out.trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** Take a key of the git configuration away. */
function unsetGitConfig(repo: string, key: string, scope: "--local" | "--global"): void {
  try {
    execFileSync("git", ["config", scope, "--unset", key], {
      cwd: repo,
      env: gitEnvironment(),
      stdio: ["ignore", "ignore", "ignore"],
    })
  } catch {
    // the key was not set - nothing to take away
  }
}

/** The folder of the git directory of the repository. */
function gitDirOf(repo: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: repo,
      env: gitEnvironment(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const value = out.trim()
    return value.length > 0 ? value : join(repo, ".git")
  } catch {
    return join(repo, ".git")
  }
}

/** The folder of the hooks of the repository: the one of the configuration, or the one of git. */
function hooksDirOf(repo: string): string {
  const configured = gitConfig(repo, "core.hooksPath", "--local") ?? gitConfig(repo, "core.hooksPath", "--global")
  if (configured !== undefined) return resolve(repo, configured)
  return join(gitDirOf(repo), "hooks")
}

/**
 * Whether the commit-msg hook runs in the repository.
 *
 * The hook of the repository is the one in the folder that `core.hooksPath` names, and the one
 * in the folder of the git directory when no path is configured.
 */
export function commitMsgHookState(repo: string): CommitMsgHookState {
  const where = hooksDirOf(repo)
  const file = join(where, "commit-msg")
  if (!existsSync(file)) {
    return { installed: false, where, detail: `no commit-msg hook in ${where}` }
  }
  return { installed: true, where, detail: `the commit-msg hook of ${where}` }
}

/**
 * Remove the hooks that rattorney installed in the repository.
 *
 * The path of the hooks is taken away when it names the hooks of the package of rattorney, and
 * the commit-msg hook of the repository itself is taken away when rattorney wrote it. The hooks
 * of another tool and the flag of the commit format of another tool stay as they are.
 */
export function removeRattorneyHooks(repo: string): string[] {
  const removed: string[] = []
  let own: string | undefined
  try {
    own = packageHooksDir()
  } catch {
    own = undefined
  }
  for (const scope of ["--local", "--global"] as const) {
    const configured = gitConfig(repo, "core.hooksPath", scope)
    if (configured === undefined) continue
    if (own === undefined || resolve(repo, configured) !== resolve(own)) continue
    unsetGitConfig(repo, "core.hooksPath", scope)
    removed.push(`core.hooksPath (${scope})`)
  }
  const file = join(hooksDirOf(repo), "commit-msg")
  if (existsSync(file) && readFileSync(file, "utf8").includes(RATTORNEY_HOOK_MARKER)) {
    rmSync(file)
    removed.push(file)
  }
  if (gitConfig(repo, "rattorney.commitFormat", "--local") !== undefined) {
    unsetGitConfig(repo, "rattorney.commitFormat", "--local")
    removed.push("rattorney.commitFormat")
  }
  return removed
}
