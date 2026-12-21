import { AGENTIC_IDES } from "@cmoniq/cmoniq-ide-adapter"
import { levelOf, type LevelNode } from "./levels.js"

/**
 * The level of the skills group (SRQ-RAT-155, SRQ-RAT-156): the usage skills compiled from the
 * rizzdeck of rattorney.
 */
export const SKILLS_LEVEL: LevelNode = levelOf(
  "skills",
  "the usage skills compiled from the rizzdeck",
  "sync|check|render [options]",
  [],
  [
    levelOf(
      "sync",
      "write the skills into the skill folders of the IDEs",
      `[--ide auto|none|${AGENTIC_IDES.join("|")}] [--dry-run] [--json]`,
      ["--ide", "--dry-run", "--json"],
    ),
    levelOf("check", "whether the skill folders match the configuration", "[--ide <ides>] [--json]", ["--ide", "--json"]),
    levelOf("render", "print the compiled skills without writing them", "[--ide <ide>] [--skill <id>] [--json]", ["--ide", "--skill", "--json"]),
  ],
)
