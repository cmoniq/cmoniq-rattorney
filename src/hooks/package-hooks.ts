/**
 * The folder of the hooks that the package of rattorney ships.
 *
 * The hooks live beside the code of the package: the folder that holds `hooks/pre-commit`
 * above the module that asks for it. A package without that folder has no hooks, and the
 * caller says so instead of installing nothing.
 */
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** The hook files that the package ships. */
export const PACKAGE_HOOK_FILES = [
  "pre-commit",
  "post-commit",
  "pre-push",
  "pre-merge-commit",
  "commit-msg",
] as const

/**
 * The folder of the hooks of the package.
 *
 * The search walks up from the module: the source of the package keeps them in `hooks/` beside
 * the source, and the build keeps them in `hooks/` beside the build.
 */
export function packageHooksDir(start: string = dirname(fileURLToPath(import.meta.url))): string {
  const candidates = [resolve(start, "../../../hooks"), resolve(start, "../../hooks")]
  for (const dir of candidates) {
    if (existsSync(join(dir, "pre-commit"))) return dir
  }
  throw new Error(`Could not locate rattorney hooks directory near ${start}`)
}
