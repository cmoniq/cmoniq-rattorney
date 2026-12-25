import { resolve } from "node:path"
import { shellEffects } from "./checkout-effects.js"
import { SUBSTITUTION_WORD } from "./split-command-substitutions.js"
import { SHELL_TOOLS, extractWrittenPaths, shellCommandOf } from "./write-detect.js"

/**
 * The places a finished call wrote to, as absolute paths in the order the call wrote them.
 *
 * Only what is known counts. A program that writes files of its own names none, and neither does
 * a name in a folder that the command computes: placing it in the folder of the session would be
 * a guess. Of `/tmp/$name` the known folder counts.
 */
export function knownWrites(tool: string, input: Record<string, unknown>, dir: string): string[] {
  if (!SHELL_TOOLS.has(tool.trim().toLowerCase())) {
    return extractWrittenPaths(tool, input, dir).map((path) => resolve(dir, path))
  }
  const places = shellEffects(shellCommandOf(input), dir).flatMap(({ opaque, path }) =>
    opaque || path === undefined || path.includes(SUBSTITUTION_WORD) ? [] : [path],
  )
  // The last write of a place is the one that tells where the work went.
  return places.filter((path, index) => places.lastIndexOf(path) === index)
}
