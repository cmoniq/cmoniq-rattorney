import { levelOf, type LevelNode } from "./levels.js"

/**
 * The levels of the primary group (SRQ-RAT-164).
 *
 * The group works on the primary checkout of a repository - the checkout the sessions land
 * into, the one that carries their uncommitted work.
 */

/** The level of the primary group. */
export const PRIMARY_LEVEL: LevelNode = levelOf(
  "primary",
  "the primary checkout of the repository",
  "realign [options]",
  [],
  [
    levelOf(
      "realign",
      "move the local base branch onto the remote base branch",
      "[--apply] [--json]",
      ["--apply", "--json"],
    ),
  ],
)
