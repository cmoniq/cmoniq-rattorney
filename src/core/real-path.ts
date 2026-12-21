/**
 * The real file behind a path.
 *
 * The claims of the sessions are about files, not about names of paths: two checkouts that
 * reach one file through a symlink - the shared results directory is one - share the bytes.
 * A write of one session would be the write of the other, and there is nothing to merge.
 * Two files that merely carry the same name in two checkouts are a different matter: they
 * are separate files, and their conflict waits for the merge.
 */

import { realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

/**
 * The real path of a target, resolved against a base directory.
 *
 * The target need not exist: the nearest existing ancestor is resolved and the rest of the
 * path is appended, so that a file that is about to be written is keyed on the file it
 * will be. A path that cannot be resolved at all keeps its absolute form.
 */
export function realPathOf(baseDir: string, target: string): string {
  const absolute = resolve(baseDir, target)
  let current = absolute
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      tail.unshift(basename(current))
      current = parent
    }
  }
}
