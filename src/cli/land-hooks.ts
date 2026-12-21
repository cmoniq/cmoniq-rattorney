import { REPO_LAND_FILE } from "../charter/repo-config.js"
import { readLandHooksConfig, type LandHooksConfig } from "../land/land-hooks-config.js"
import { refusalMessage } from "../logging/refusal-message.js"

/**
 * The commands of the repository around its landings, read from the repository itself
 * (SRQ-RAT-153, SRQ-RAT-161).
 *
 * A repository that carries no file runs no command of its own; a file that cannot be read
 * refuses the landing, and the refusal names the file and the way out.
 */
export interface LandHooksOf {
  /** The commands of the repository; absent when the repository names none. */
  readonly hooks?: LandHooksConfig
  /** The refusal of a file that cannot be read; empty when the file is fine. */
  readonly refusal: string
}

/** Read the commands of the repository around its landings. */
export function landHooksOf(repoRoot: string): LandHooksOf {
  try {
    return { hooks: readLandHooksConfig(repoRoot), refusal: "" }
  } catch (err) {
    return {
      refusal: refusalMessage({
        verdict: "REFUSED: the commands of the landings of the repository cannot be read.",
        cause: err instanceof Error ? err.message : String(err),
        wayOut: [
          "  Fix the file, or take it out of the repository:",
          `    ${REPO_LAND_FILE}`,
        ].join("\n"),
      }),
    }
  }
}
