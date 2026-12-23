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

export const TELEMETRY_LEVEL: LevelNode = levelOf(
  "telemetry",
  "inspect or toggle optional anonymous daily health pulse and local check-ins",
  "[status|preview|enable|mute|disable|reset-id] [--json]",
  ["--json"],
  [
    levelOf("status", "show telemetry consent, installId, and pre-idle scores", "[--json]", ["--json"]),
    levelOf("preview", "print the exact verbatim daily pulse JSON without sending", "[--json]", ["--json"]),
    levelOf("enable", "opt into the anonymous daily health pulse", "[--json]", ["--json"]),
    levelOf("mute", "mute local pre-idle check-ins", "[--json]", ["--json"]),
    levelOf("disable", "disable telemetry and check-ins and delete installId", "[--json]", ["--json"]),
    levelOf("reset-id", "rotate installId to a fresh random UUIDv4", "[--json]", ["--json"]),
  ],
)

export const PRODUCT_FEEDBACK_LEVEL: LevelNode = levelOf(
  "feedback",
  "preview or submit voluntary redacted product feedback",
  "[--rating 1-5] [--category <cat>] [--summary <text>] [--origin human|agent_assisted] [--ide <ide>] [--event-code <code>] [--dry-run|--send] [--json]",
  ["--rating", "--category", "--summary", "--origin", "--ide", "--event-code", "--dry-run", "--send", "--json"],
)
