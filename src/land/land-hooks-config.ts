import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { REPO_LAND_FILE } from "../charter/repo-config.js"

/**
 * The commands that run around a landing (SRQ-RAT-153, SRQ-RAT-161).
 *
 * The file lives in the repository itself (`.rattorney/land.json`), so every repository
 * decides on its own which steps run around its landings. A command that runs before the
 * landing refuses it when it fails, a command that runs after it warns when it fails.
 *
 * ```json
 * {
 *   "before": ["my-check"],
 *   "after_rebase": ["my-fast-recheck"],
 *   "after": ["my-locked-step"],
 *   "after_unlocked": ["my-slow-or-network-step"]
 * }
 * ```
 */

/** What the repository names about the commands around its landings. */
export interface LandHooksConfig {
  /** The file the configuration was read from. */
  readonly source: string
  /** The commands that run before the landing; a failure refuses the landing. */
  readonly before: readonly string[]
  /** Commands that run after rebase and before push ONLY when the base commit changed; a failure refuses the push. */
  readonly afterRebase?: readonly string[]
  /** The commands that run after the landing while holding the landing lock; a failure warns and the landing stands. */
  readonly after: readonly string[]
  /** Commands that run after the landing and after releasing the landing lock; a failure warns and the landing stands. */
  readonly afterUnlocked?: readonly string[]
}

/** A configuration file that cannot be read as the configuration of the commands of a landing. */
export class LandHooksConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LandHooksConfigError"
  }
}

/** The commands of one key, read from the file. */
function commandsOf(raw: unknown, key: string, source: string): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.every((entry) => typeof entry === "string" && entry.trim() !== "")) {
    throw new LandHooksConfigError(`"${key}" in ${source} must be an array of non-empty commands.`)
  }
  return raw.map((entry) => (entry as string).trim())
}

/**
 * Read the commands that run around the landings of a repository.
 *
 * A repository that carries no file runs no command of its own - the answer is `undefined`.
 * A file that cannot be read is a refusal: the message names the file and the value that is
 * wrong.
 */
export function readLandHooksConfig(repoRoot: string): LandHooksConfig | undefined {
  const file = join(repoRoot, REPO_LAND_FILE)
  if (!existsSync(file)) return undefined
  let raw: unknown
  try {
    raw = readJsonConfig(file)
  } catch (cause) {
    throw new LandHooksConfigError(
      `Could not read the commands of the landings ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new LandHooksConfigError(`${file} must hold a JSON object.`)
  }
  const table = raw as Record<string, unknown>
  if (table["after_rebase"] !== undefined && table["afterRebase"] !== undefined) {
    throw new LandHooksConfigError(
      `${file} defines both "after_rebase" and "afterRebase"; keep only "after_rebase".`,
    )
  }
  if (table["after_unlocked"] !== undefined && table["afterUnlocked"] !== undefined) {
    throw new LandHooksConfigError(
      `${file} defines both "after_unlocked" and "afterUnlocked"; keep only "after_unlocked".`,
    )
  }
  const afterRebaseKey = table["after_rebase"] !== undefined ? "after_rebase" : "afterRebase"
  const afterUnlockedKey = table["after_unlocked"] !== undefined ? "after_unlocked" : "afterUnlocked"
  return {
    source: file,
    before: commandsOf(table["before"], "before", file),
    afterRebase: commandsOf(table[afterRebaseKey], afterRebaseKey, file),
    after: commandsOf(table["after"], "after", file),
    afterUnlocked: commandsOf(table[afterUnlockedKey], afterUnlockedKey, file),
  }
}
