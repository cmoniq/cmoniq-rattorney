import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** The allowlist inside the repository root that names the isolated branches. */
export const ISOLATED_BRANCHES_FILE = ".config/worktree-isolated-branches"

/**
 * The branches whose worktrees hold no secret and no shared working directory.
 *
 * A session in such a worktree claims nothing: the cross-session scope check neither blocks
 * nor advises about its paths - keeping automated agents isolated from the primary checkout.
 */
export function readIsolatedBranches(repoRoot: string): Set<string> {
  const file = join(repoRoot, ISOLATED_BRANCHES_FILE)
  if (!existsSync(file)) return new Set<string>()
  const branches = new Set<string>()
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const name = line.trim()
    if (!name || name.startsWith("#")) continue
    branches.add(name)
  }
  return branches
}
