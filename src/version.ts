import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** How far above this module package.json may lie (source, dist/src, or dist/build-<id>/src). */
const MAX_PACKAGE_LEVELS_UP = 5

/** Read the package version from the nearest package.json above this module. */
function readPackageVersion(start: string = dirname(fileURLToPath(import.meta.url))): string {
  let current = start
  for (let level = 0; level <= MAX_PACKAGE_LEVELS_UP; level += 1) {
    const candidate = join(current, "package.json")
    if (existsSync(candidate)) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error(`ERROR: package.json with a version field was not found above ${start}.`)
}

/** The version of rattorney, read from package.json so one file holds it. */
export const VERSION: string = readPackageVersion()
