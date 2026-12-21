import { levelOf, type LevelNode } from "./levels.js"

/**
 * The levels of the lifecycle of the tool (SRQ-RAT-170, SRQ-RAT-171, SRQ-RAT-172, SRQ-RAT-173):
 * the install, the update, the doctor and the uninstall.
 *
 * They are the commands of the standard of the public kit, so they sit at the root of the tree
 * and every one of them takes `--json`.
 */
export const INIT_LEVEL: LevelNode = levelOf(
  "init",
  "install rattorney on the machine",
  "[--yes] [--json]",
  ["--yes", "--json"],
)

export const UPDATE_LEVEL: LevelNode = levelOf(
  "update",
  "bring the machine to the current version of rattorney",
  "[--repo <dir>] [--json]",
  ["--repo", "--json"],
)

export const DOCTOR_LEVEL: LevelNode = levelOf(
  "doctor",
  "whether the machine is ready for rattorney",
  "[--repo <dir>] [--json]",
  ["--repo", "--json"],
)

export const UNINSTALL_LEVEL: LevelNode = levelOf(
  "uninstall",
  "take rattorney off the machine",
  "[--repo <dir>] [--purge] [--json]",
  ["--repo", "--purge", "--json"],
)
