import { spawnSync } from "node:child_process"

/**
 * The text hashes of the requirements, as reqcoon answers them.
 *
 * The hash of a requirement is the hash of its id and its wording alone (SRQ-REQ-088). The
 * attorney keeps the hash of every governing requirement in the requirement context, and the
 * comparison of the stored hash with the current one tells a fresh context from a stale one.
 *
 * Reqcoon is asked over its command line: the attorney is a program of the workspace, and
 * the workspace is the place where reqcoon keeps its manifests.
 */

/** The time the lookup may take before it is given up on. */
const LOOKUP_TIMEOUT_MS = 10_000

/**
 * The current text hashes of the given requirement ids.
 *
 * `undefined` means that reqcoon did not answer: the binary is missing, the workspace holds
 * no manifest or the answer could not be read. The caller decides what an unanswered lookup
 * means - the gate accepts a context it cannot check and says so in the log.
 */
export function readRequirementTextHashes(
  root: string | undefined,
  ids: readonly string[],
): ReadonlyMap<string, string> | undefined {
  if (!root || ids.length === 0) return undefined
  const result = spawnSync("reqcoon", ["show", ...ids, "--json", "--root", root], {
    encoding: "utf8",
    timeout: LOOKUP_TIMEOUT_MS,
  })
  if (result.error || result.status !== 0) return undefined
  return readHashes(result.stdout)
}

/** The hashes of the answer of reqcoon, when the answer holds them. */
function readHashes(output: string): ReadonlyMap<string, string> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return undefined
  }
  const items = (parsed as { items?: unknown }).items
  if (!Array.isArray(items)) return undefined
  const hashes = new Map<string, string>()
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    const entry = item as { id?: unknown; textHash?: unknown }
    if (typeof entry.id !== "string" || typeof entry.textHash !== "string") continue
    hashes.set(entry.id, entry.textHash)
  }
  return hashes
}
